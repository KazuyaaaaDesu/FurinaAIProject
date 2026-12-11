import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import {
  VRMAnimationLoaderPlugin,
  createVRMAnimationClip,
  type VRMAnimation,
} from "@pixiv/three-vrm-animation";
import {
  VRMLoaderPlugin,
  VRMUtils,
  type VRM,
} from "@pixiv/three-vrm";
import {
  isMotionManifest,
  PetBehaviorController,
  type MotionDefinition,
} from "./petBehavior";
import {
  chooseGesture,
  nextPersonalityWait,
  type PersonalityMode,
} from "./LumiPersonality";
import {
  DEFAULT_DESKTOP_STAGE_SETTINGS,
  type CharacterScreenGeometry,
  type DesktopStageSettings,
} from "./desktopStage";

type Emotion = "neutral" | "happy" | "relaxed" | "surprised" | "sad";

type MotionLoadState = "loading" | "ready" | "partial" | "failed";

type MotionDebugItem = MotionDefinition & {
  state: MotionLoadState;
  message: string;
  trackCount: number;
  retargetedTracks: string[];
  remappedTracks: string[];
  skippedTracks: string[];
  missingBones: string[];
  duplicateTracks: string[];
  invalidValues: string[];
};

type LoadedMotion = {
  definition: MotionDefinition;
  clip: THREE.AnimationClip;
  trackLayout: string;
};

type MotionTransition = {
  from: Map<THREE.AnimationAction, number>;
  to: THREE.AnimationAction;
  elapsed: number;
  duration: number;
};

const EMOTION_NAMES = ["happy", "relaxed", "surprised", "sad"] as const;
const SHOW_MOTION_DEBUG =
  new URLSearchParams(window.location.search).get("debugMotions") === "1";
const SHOW_AUTONOMOUS_DEBUG =
  new URLSearchParams(window.location.search).get("debugAutonomous") === "1";

const autonomousLogLast: Record<string, number> = {};
const autonomousLog = (key: string, message: string) => {
  if (!SHOW_AUTONOMOUS_DEBUG) return;
  const now = performance.now();
  const last = autonomousLogLast[key] ?? -Infinity;
  if (now - last < 1000) return;
  autonomousLogLast[key] = now;
  console.info(`[Lumi autonomous] ${message}`);
};

const EMOTION_WEIGHTS: Record<
  Emotion,
  ReadonlyArray<readonly [string, number]>
> = {
  neutral: [],
  happy: [["happy", 0.85]],
  relaxed: [
    ["relaxed", 0.75],
    ["happy", 0.12],
  ],
  surprised: [["surprised", 0.8]],
  sad: [["sad", 0.75]],
};

function smoothStep(value: number) {
  const t = THREE.MathUtils.clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function getTrackLayout(clip: THREE.AnimationClip) {
  return clip.tracks
    .map((track) => `${track.name}:${track.ValueTypeName}`)
    .sort()
    .join("|");
}

export default function VRMViewer({
  roamingEnabled,
  autonomousBehaviorEnabled,
  personalityMode,
  onPetClick,
  onPointerInteractive,
  onCharacterGeometryChange,
  characterSettings,
}: {
  roamingEnabled: boolean;
  autonomousBehaviorEnabled: boolean;
  personalityMode: PersonalityMode;
  onPetClick: (geometry: CharacterScreenGeometry) => void;
  onPointerInteractive: (interactive: boolean) => void;
  onCharacterGeometryChange: (
    geometry: CharacterScreenGeometry | null,
  ) => void;
  characterSettings: Pick<
    DesktopStageSettings,
    | "characterScale"
    | "characterX"
    | "characterY"
    | "facingDegrees"
    | "walkingSpeed"
  >;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onPetClickRef = useRef(onPetClick);
  const onPointerInteractiveRef = useRef(onPointerInteractive);
  const onCharacterGeometryChangeRef = useRef(onCharacterGeometryChange);
  const characterSettingsRef = useRef(characterSettings);
  const [status, setStatus] = useState("Loading Furina...");
  const [failed, setFailed] = useState(false);
  const [motionDebugItems, setMotionDebugItems] = useState<MotionDebugItem[]>(
    [],
  );
  const [activeMotionId, setActiveMotionId] = useState<string | null>(null);
  const [transitionDuration, setTransitionDuration] = useState(0.32);
  const [returnTransitionDuration, setReturnTransitionDuration] =
    useState(0.5);
  const transitionDurationRef = useRef(0.32);
  const returnTransitionDurationRef = useRef(0.5);
  const roamingEnabledRef = useRef(roamingEnabled);
  const autonomousBehaviorEnabledRef = useRef(autonomousBehaviorEnabled);
  const personalityModeRef = useRef<PersonalityMode>(personalityMode);
  const roamDiagnosticsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    onPetClickRef.current = onPetClick;
  }, [onPetClick]);

  useEffect(() => {
    onPointerInteractiveRef.current = onPointerInteractive;
  }, [onPointerInteractive]);

  useEffect(() => {
    onCharacterGeometryChangeRef.current = onCharacterGeometryChange;
  }, [onCharacterGeometryChange]);

  useEffect(() => {
    characterSettingsRef.current = characterSettings;
  }, [characterSettings]);

  useEffect(() => {
    roamingEnabledRef.current = roamingEnabled;
    console.info(
      `Furina roaming preference ${roamingEnabled ? "enabled" : "paused"}.`,
    );
  }, [roamingEnabled]);

  useEffect(() => {
    personalityModeRef.current = personalityMode;
  }, [personalityMode]);

  useEffect(() => {
    autonomousBehaviorEnabledRef.current = autonomousBehaviorEnabled;
    autonomousLog(
      "toggle",
      `Autonomous behavior ${autonomousBehaviorEnabled ? "enabled" : "disabled"}.`,
    );
  }, [autonomousBehaviorEnabled]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let frameId = 0;
    let vrm: VRM | null = null;
    autonomousLog(
      "mount",
      `VRMViewer mounted (mode=3d, autonomous=${autonomousBehaviorEnabledRef.current ? "on" : "off"}, electron=${typeof window.sakuraDesktop !== "undefined"}).`,
    );
    let mixer: THREE.AnimationMixer | null = null;
    let activeAction: THREE.AnimationAction | null = null;
    let activeMotion: LoadedMotion | null = null;
    let transition: MotionTransition | null = null;
    let controlledActions = new Map<THREE.AnimationAction, number>();
    const behaviorController = new PetBehaviorController();
    let activeBehaviorToken: number | null = null;
    let reactionBehaviorToken: number | null = null;
    let reactionTimer: number | null = null;
    let pendingMotionId: string | null = null;
    let motionManifestLoaded = false;
    let knockInProgress = false;
    let pendingKnock = false;
    let knockCyclesCompleted = 0;
    let knockPauseTimer: number | null = null;
    let roamPhase: "waiting" | "starting" | "moving" | "stopping" = "waiting";
    let roamWaitRemaining = 3 + Math.random() * 3;
    let roamElapsed = 0;
    let roamDuration = 0;
    let roamStartX = 0;
    let roamTargetX = 0;
    const roamStartRotation = new THREE.Quaternion();
    const roamTargetRotation = new THREE.Quaternion();
    let autonomousWaitRemaining = 0;
    let autonomousScheduled = false;
    const recentAutonomousGestures: string[] = [];
    const AUTONOMOUS_GESTURE_IDS = ["wave", "presenting", "openarms"];
    let appliedCharacterSettingsValue: typeof characterSettings | null = null;
    let originalRootX = 0;
    let modelRootBaseX = 0;
    let modelRootBaseY = 0;
    let maximumRoamOffset = 0;
    let maximumVerticalOffset = 0;
    let roamStopElapsed = 0;
    let warnNoRoamSpace = false;
    let loggedRoamingReady = false;
    let lastRoamDiagnosticAt = -Infinity;
    let previousTime = 0;
    let modelHeight = 1;
    let modelWidth = 0;
    let modelUnitHeight = 1;
    let modelUnitWidth = 0;
    let modelBaseCameraDistance = 0;
    let modelViewDistance = 0;
    let originalRootY = 0;
    const originalRootRotation = new THREE.Quaternion();
    const modelBaseRotation = new THREE.Quaternion();
    const modelStageCenter = new THREE.Vector3();
    const cameraTarget = new THREE.Vector3();
    const cameraDirection = new THREE.Vector3();
    let currentEmotion: Emotion = "happy";
    let nextBlinkAt = 3;
    let blinkStartedAt = -1;

    const motionsById = new Map<string, LoadedMotion>();
    const motionDefinitionsById = new Map<string, MotionDefinition>();
    const availableExpressions = new Set<string>();
    const targetExpressions: Record<string, number> = {};
    const currentExpressions: Record<string, number> = {};
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let canvasPointerDown: { x: number; y: number } | null = null;
    let pointerRegionActive: boolean | null = null;
    let lastCharacterGeometryReport = 0;
    let lastCharacterGeometry: CharacterScreenGeometry | null = null;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
    camera.position.set(0, 1.25, 3.2);
    camera.lookAt(0, 1.15, 0);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: "high-performance",
      });
    } catch (error) {
      console.error("Furina 3D viewer could not initialize WebGL:", error);
      const statusElement = host.querySelector(".Lumi-vrm-status");
      if (statusElement) {
        statusElement.textContent =
          "3D viewer unavailable: WebGL could not be initialized. Enable hardware acceleration or check your graphics drivers.";
        statusElement.classList.add("is-error");
      }
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    host.appendChild(renderer.domElement);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x64748b, 2));

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(1, 2, 3);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x9bdcff, 1.1);
    fillLight.position.set(-2, 1, -1);
    scene.add(fillLight);

    const getCharacterGeometry = () => {
      if (!vrm) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;

      vrm.scene.updateMatrixWorld(true);
      camera.updateMatrixWorld(true);
      const bounds = new THREE.Box3().setFromObject(vrm.scene);
      if (bounds.isEmpty()) return null;
      const corners = [
        new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.min.z),
        new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.max.z),
        new THREE.Vector3(bounds.min.x, bounds.max.y, bounds.min.z),
        new THREE.Vector3(bounds.min.x, bounds.max.y, bounds.max.z),
        new THREE.Vector3(bounds.max.x, bounds.min.y, bounds.min.z),
        new THREE.Vector3(bounds.max.x, bounds.min.y, bounds.max.z),
        new THREE.Vector3(bounds.max.x, bounds.max.y, bounds.min.z),
        new THREE.Vector3(bounds.max.x, bounds.max.y, bounds.max.z),
      ];
      const projected = corners.map((corner) =>
        corner.project(camera),
      );
      const visible = projected.filter(
        (point) => point.z >= -1 && point.z <= 1,
      );
      if (visible.length === 0) return null;

      const left = Math.max(
        0,
        Math.min(...visible.map((point) => ((point.x + 1) * rect.width) / 2)),
      );
      const right = Math.min(
        rect.width,
        Math.max(...visible.map((point) => ((point.x + 1) * rect.width) / 2)),
      );
      const top = Math.max(
        0,
        Math.min(...visible.map((point) => ((1 - point.y) * rect.height) / 2)),
      );
      const bottom = Math.min(
        rect.height,
        Math.max(...visible.map((point) => ((1 - point.y) * rect.height) / 2)),
      );
      if (right < left || bottom < top) return null;

      return {
        viewportWidth: rect.width,
        viewportHeight: rect.height,
        left,
        top,
        right,
        bottom,
        anchorX: right,
        anchorY: bottom,
      } satisfies CharacterScreenGeometry;
    };

    const reportCharacterGeometry = (time: number, force = false) => {
      if (!force && time - lastCharacterGeometryReport < 33) return;
      lastCharacterGeometryReport = time;
      const geometry = getCharacterGeometry();
      if (!geometry) return;
      const previous = lastCharacterGeometry;
      if (
        !force &&
        previous &&
        Math.abs(previous.anchorX - geometry.anchorX) < 0.75 &&
        Math.abs(previous.anchorY - geometry.anchorY) < 0.75 &&
        Math.abs(previous.left - geometry.left) < 0.75 &&
        Math.abs(previous.top - geometry.top) < 0.75 &&
        Math.abs(previous.right - geometry.right) < 0.75 &&
        Math.abs(previous.bottom - geometry.bottom) < 0.75 &&
        previous.viewportWidth === geometry.viewportWidth &&
        previous.viewportHeight === geometry.viewportHeight
      ) {
        return;
      }
      lastCharacterGeometry = geometry;
      onCharacterGeometryChangeRef.current(geometry);
    };

    const updateCanvasPointer = (event: MouseEvent) => {
      if (!vrm) return;
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointer.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -(((event.clientY - rect.top) / rect.height) * 2 - 1),
      );
      raycaster.setFromCamera(pointer, camera);
      const interactive =
        raycaster.intersectObject(vrm.scene, true).length > 0;
      if (interactive !== pointerRegionActive) {
        pointerRegionActive = interactive;
        onPointerInteractiveRef.current(interactive);
      }
    };

    const handleHostMessage = (event: MessageEvent) => {
      // The host posts JSON strings (or structured objects); both are untrusted
      // input, so the shape is checked before any field is read.
      let parsed: unknown = event.data;
      if (typeof parsed === "string") {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          return;
        }
      }
      if (!parsed || typeof parsed !== "object") return;
      const data = parsed as { type?: unknown; x?: unknown; y?: unknown };
      if (data.type !== "mouse-move") return;
      if (typeof data.x !== "number" || typeof data.y !== "number") return;
      if (!vrm) return;

      const width = renderer.domElement.clientWidth || renderer.domElement.width;
      const height = renderer.domElement.clientHeight || renderer.domElement.height;
      if (!width || !height) return;

      // Convert global WPF window-relative coordinates to normalized device coordinates (-1 to +1)
      pointer.set(
        (data.x / width) * 2 - 1,
        -((data.y / height) * 2 - 1),
      );

      raycaster.setFromCamera(pointer, camera);
      const interactive =
        raycaster.intersectObject(vrm.scene, true).length > 0;
      if (interactive !== pointerRegionActive) {
        pointerRegionActive = interactive;
        onPointerInteractiveRef.current(interactive);
      }
    };

    window.chrome?.webview?.addEventListener("message", handleHostMessage);

    const handleCanvasPointerDown = (event: PointerEvent) => {
      canvasPointerDown = { x: event.clientX, y: event.clientY };
      updateCanvasPointer(event);
    };

    const handleCanvasPointerLeave = () => {
      pointerRegionActive = false;
      onPointerInteractiveRef.current(false);
    };

    // WebView2/WPF can route double-clicks on the WebGL canvas differently
    // from clicks on the PNG and Live2D renderers. Handle the toolbar gesture
    // directly on the 3D canvas so it works in every display mode.
    const handleCanvasDoubleClick = () => {
      window.chrome?.webview?.postMessage(
        JSON.stringify({ type: "open-control-menu" }),
      );
    };

    const handleCanvasClick = (event: MouseEvent) => {
      if (!vrm) return;
      if (canvasPointerDown) {
        const distance = Math.hypot(
          event.clientX - canvasPointerDown.x,
          event.clientY - canvasPointerDown.y,
        );
        canvasPointerDown = null;
        if (distance > 8) return;
      }

      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      pointer.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -(((event.clientY - rect.top) / rect.height) * 2 - 1),
      );
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObject(vrm.scene, true).length > 0;
      pointerRegionActive = hit;
      onPointerInteractiveRef.current(hit);
      if (hit) {
        const geometry = getCharacterGeometry();
        if (geometry) {
          lastCharacterGeometry = geometry;
          onCharacterGeometryChangeRef.current(geometry);
          onPetClickRef.current(geometry);
        }
      }
    };

    renderer.domElement.addEventListener("pointermove", updateCanvasPointer);
    renderer.domElement.addEventListener("mousemove", updateCanvasPointer);
    renderer.domElement.addEventListener("pointerdown", handleCanvasPointerDown);
    renderer.domElement.addEventListener("pointerleave", handleCanvasPointerLeave);
    renderer.domElement.addEventListener("click", handleCanvasClick);
    renderer.domElement.addEventListener(
      "dblclick",
      handleCanvasDoubleClick,
    );

    const updateCameraFraming = () => {
      if (modelWidth <= 0 || modelBaseCameraDistance <= 0) return;

      const tangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const stageHeightScale =
        Math.max(host.clientHeight, 1) /
        DEFAULT_DESKTOP_STAGE_SETTINGS.height;
      const horizontalMargin = modelUnitHeight * 0.035;
      const roamAllowance = modelUnitHeight * 0.25;
      const requiredHalfWidth =
        modelUnitWidth / 2 + horizontalMargin + roamAllowance;
      const requiredDistanceForWidth =
        (requiredHalfWidth * stageHeightScale) /
        (tangent * camera.aspect);
      const requiredDistanceForHeight =
        ((modelUnitHeight / 2 +
          modelUnitHeight * 0.27 +
          modelUnitHeight * 0.035) *
          stageHeightScale) /
        tangent;

      modelViewDistance = Math.max(
        modelUnitHeight * 1.7 * stageHeightScale,
        requiredDistanceForWidth,
        requiredDistanceForHeight,
      );
      modelBaseCameraDistance = modelUnitHeight * 1.7 * stageHeightScale;
      camera.position
        .copy(cameraTarget)
        .addScaledVector(cameraDirection, modelViewDistance);
      camera.lookAt(cameraTarget);

      const visibleHalfWidth = tangent * modelViewDistance * camera.aspect;
      const actualHorizontalMargin = modelHeight * 0.035;
      maximumRoamOffset = Math.max(
        0,
        visibleHalfWidth - modelWidth / 2 - actualHorizontalMargin,
      );
      const visibleHalfHeight = tangent * modelViewDistance;
      maximumVerticalOffset = Math.max(
        0,
        visibleHalfHeight -
          modelHeight / 2 -
          actualHorizontalMargin -
          Math.abs(cameraTarget.y - modelStageCenter.y),
      );
    };

    let appliedCharacterSettings = "";
    const applyCharacterSettings = (force = false) => {
      if (!vrm) return;
      const settings = characterSettingsRef.current;
      const settingsKey = [
        settings.characterScale,
        settings.characterX,
        settings.characterY,
        settings.facingDegrees,
        settings.walkingSpeed,
      ].join(":");
      if (!force && settingsKey === appliedCharacterSettings) return;
      const previousSettings = appliedCharacterSettingsValue;
      const preserveCurrentPosition =
        previousSettings !== null &&
        settings.characterScale !== previousSettings.characterScale &&
        settings.characterX === previousSettings.characterX &&
        settings.characterY === previousSettings.characterY &&
        settings.facingDegrees === previousSettings.facingDegrees &&
        settings.walkingSpeed === previousSettings.walkingSpeed;
      const previousRootX = vrm.scene.position.x;
      const previousRootY = vrm.scene.position.y;

      if (roamPhase !== "waiting") {
        roamPhase = "waiting";
        roamWaitRemaining = 3 + Math.random() * 3;
        if (activeMotion?.definition.id === "walking") {
          behaviorController.setBase("idle");
          playIdleMotion(returnTransitionDurationRef.current);
        }
      }

      vrm.scene.scale.setScalar(settings.characterScale);
      vrm.scene.quaternion
        .copy(modelBaseRotation)
        .multiply(
          new THREE.Quaternion().setFromAxisAngle(
            new THREE.Vector3(0, 1, 0),
            THREE.MathUtils.degToRad(settings.facingDegrees),
          ),
        );
      vrm.scene.updateMatrixWorld(true);

      const bounds = new THREE.Box3().setFromObject(vrm.scene);
      const size = bounds.getSize(new THREE.Vector3());
      const center = bounds.getCenter(new THREE.Vector3());
      modelHeight = Math.max(size.y, 0.1);
      modelWidth = size.x;
      modelUnitHeight = modelHeight / settings.characterScale;
      modelUnitWidth = modelWidth / settings.characterScale;
      modelStageCenter.set(
        center.x - vrm.scene.position.x,
        center.y - vrm.scene.position.y,
        center.z - vrm.scene.position.z,
      );
      cameraTarget.set(
        modelStageCenter.x,
        modelStageCenter.y + modelHeight * 0.05,
        modelStageCenter.z,
      );
      modelBaseCameraDistance = modelHeight * 1.7;
      updateCameraFraming();

      originalRootX = modelRootBaseX;
      originalRootY = modelRootBaseY + settings.characterY * maximumVerticalOffset;
      vrm.scene.position.x = preserveCurrentPosition
        ? THREE.MathUtils.clamp(
            previousRootX,
            originalRootX - maximumRoamOffset,
            originalRootX + maximumRoamOffset,
          )
        : originalRootX + settings.characterX * maximumRoamOffset;
      vrm.scene.position.y = preserveCurrentPosition
        ? THREE.MathUtils.clamp(
            previousRootY,
            originalRootY - maximumVerticalOffset,
            originalRootY + maximumVerticalOffset,
          )
        : originalRootY;
      originalRootRotation
        .copy(modelBaseRotation)
        .multiply(
          new THREE.Quaternion().setFromAxisAngle(
            new THREE.Vector3(0, 1, 0),
            THREE.MathUtils.degToRad(settings.facingDegrees),
          ),
        );
      appliedCharacterSettings = settingsKey;
      appliedCharacterSettingsValue = { ...settings };
    };

    const resize = () => {
      if (disposed) return;

      const width = Math.max(host.clientWidth, 1);
      const height = Math.max(host.clientHeight, 1);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      updateCameraFraming();
      if (vrm) {
        window.requestAnimationFrame(() => {
          if (!disposed) applyCharacterSettings(true);
        });
      }
    };

    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);
    resize();

    const setEmotion = (emotion: Emotion) => {
      currentEmotion = emotion;

      for (const name of EMOTION_NAMES) {
        targetExpressions[name] = 0;
      }

      for (const [name, weight] of EMOTION_WEIGHTS[emotion]) {
        if (availableExpressions.has(name)) {
          targetExpressions[name] = weight;
        }
      }
    };

    const updateMotionDebugItem = (
      id: string,
      update: Partial<MotionDebugItem>,
    ) => {
      if (disposed) return;
      setMotionDebugItems((items) =>
        items.map((item) =>
          item.id === id ? { ...item, ...update } : item,
        ),
      );
    };

    const stopControlledActions = () => {
      for (const action of controlledActions.keys()) {
        action.stop();
      }
      controlledActions.clear();
      transition = null;
      activeAction = null;
      activeMotion = null;
    };

    const playMotion = (
      motion: LoadedMotion,
      duration = transitionDurationRef.current,
      repetitions?: number,
    ) => {
      if (!mixer || !vrm) return false;
      if (knockInProgress && motion.definition.id !== "wave") return false;
      const isKnockMotion = knockInProgress && motion.definition.id === "wave";
      if (
        !isKnockMotion &&
        !behaviorController.acceptsMotion(motion.definition)
      ) {
        console.info(
          `Ignoring "${motion.definition.label}" because a higher-priority behavior is active.`,
        );
        return false;
      }

      if (
        activeMotion?.definition.id === motion.definition.id &&
        activeAction &&
        repetitions === undefined
      ) {
        return true;
      }

      if (
        activeMotion?.definition.id === motion.definition.id &&
        activeAction &&
        repetitions !== undefined
      ) {
        activeAction.reset();
        activeAction.setLoop(THREE.LoopRepeat, repetitions);
        activeAction.clampWhenFinished = true;
        activeAction.play();
        return true;
      }

      if (motion.definition.id !== "walking" && roamPhase !== "waiting") {
        roamPhase = "stopping";
        roamStopElapsed = 0;
        roamStartRotation.copy(vrm.scene.quaternion);
      }

      const action = mixer.clipAction(motion.clip, vrm.scene);
      for (const [controlledAction, weight] of controlledActions) {
        if (weight <= 0.0001) {
          controlledAction.stop();
          controlledActions.delete(controlledAction);
        }
      }
      if (controlledActions.has(action)) {
        console.info(
          `Ignoring "${motion.definition.label}" while it is already fading out.`,
        );
        return false;
      }

      const behaviorToken = behaviorController.beginMotion(motion.definition);
      if (behaviorToken === false) return false;
      activeBehaviorToken =
        typeof behaviorToken === "number" ? behaviorToken : null;

      const from = new Map(
        [...controlledActions].filter(([, weight]) => weight > 0.0001),
      );
      const incompatibleSource = [...from.keys()].find(
        (source) => getTrackLayout(source.getClip()) !== motion.trackLayout,
      );

      if (incompatibleSource) {
        console.warn(
          `Cannot crossfade "${motion.definition.label}" because its humanoid track layout differs from the active motion. Switching without blending.`,
        );
        stopControlledActions();
      }

      action.reset();
      action.enabled = true;
      action.setEffectiveTimeScale(1);
      action.setLoop(
        repetitions !== undefined || motion.definition.loop
          ? THREE.LoopRepeat
          : THREE.LoopOnce,
        repetitions ?? (motion.definition.loop ? Infinity : 1),
      );
      action.clampWhenFinished =
        repetitions !== undefined || !motion.definition.loop;
      action.setEffectiveWeight(0);
      action.play();

      activeAction = action;
      activeMotion = motion;
      if (!disposed) setActiveMotionId(motion.definition.id);

      const transitionDuration = incompatibleSource
        ? 0
        : Math.max(0, duration);
      if (transitionDuration === 0 || from.size === 0) {
        for (const source of from.keys()) {
          source.stop();
        }
        action.setEffectiveWeight(1);
        controlledActions = new Map([[action, 1]]);
        transition = null;
      } else {
        transition = {
          from,
          to: action,
          elapsed: 0,
          duration: transitionDuration,
        };
        controlledActions = new Map(from);
        controlledActions.set(action, 0);
      }

      console.info("Furina motion playing:", motion.definition.label);
      return true;
    };

    const playIdleMotion = (duration = transitionDurationRef.current) => {
      const idle = motionsById.get("idle");
      if (idle) {
        playMotion(idle, duration);
        return;
      }

      stopControlledActions();
      if (!disposed) setActiveMotionId(null);
    };

    const handleMotionFinished = (event: { action: THREE.AnimationAction }) => {
      if (!activeAction || event.action !== activeAction) return;

      if (knockInProgress && activeMotion?.definition.id === "wave") {
        finishKnock();
        return;
      }

      const finishedMotion = activeMotion;
      const finishedId = activeMotion?.definition.id ?? null;
      if (finishedId && finishedId !== "idle") {
        autonomousLog(
          "finish",
          `Motion "${finishedMotion?.definition.label ?? finishedId}" finished; returning to ${behaviorController.base}.`,
        );
      }
      let returnBehavior = behaviorController.base;
      if (activeBehaviorToken !== null) {
        returnBehavior = behaviorController.finishTemporary(activeBehaviorToken);
        activeBehaviorToken = null;
      }

      if (returnBehavior === "walking" && roamingEnabledRef.current) {
        roamWaitRemaining = 0;
      }

      if (finishedId !== "idle") {
        const returnMotionId =
          finishedMotion?.definition.returnBehavior === "previous" &&
          returnBehavior === "talking"
            ? "talking"
            : "idle";
        const returnMotion = motionsById.get(returnMotionId);
        if (returnMotion) {
          playMotion(returnMotion, returnTransitionDurationRef.current);
        } else {
          playIdleMotion(returnTransitionDurationRef.current);
        }
      }
    };

    const playMotionById = (id: string, repetitions?: number) => {
      const motion = motionsById.get(id);
      if (!motion) {
        const definition = motionDefinitionsById.get(id);
        if (definition?.fallbackBehavior === "idle") {
          console.warn(
            `Furina motion "${id}" is unavailable; using its declared idle fallback.`,
          );
          playIdleMotion();
          return false;
        }
        console.warn(`Furina motion "${id}" is not loaded and cannot be played.`);
        return false;
      }

      return playMotion(motion, transitionDurationRef.current, repetitions);
    };

    const finishKnock = () => {
      if (!knockInProgress) return;
      knockInProgress = false;
      pendingKnock = false;
      if (activeBehaviorToken !== null) {
        behaviorController.finishTemporary(activeBehaviorToken);
        activeBehaviorToken = null;
      }
      if (knockPauseTimer !== null) {
        window.clearTimeout(knockPauseTimer);
        knockPauseTimer = null;
      }
      if (reactionTimer !== null) {
        window.clearTimeout(reactionTimer);
        reactionTimer = null;
      }
      roamPhase = "stopping";
      roamStopElapsed = 0;
      if (vrm) roamStartRotation.copy(vrm.scene.quaternion);
      playIdleMotion(returnTransitionDurationRef.current);
      window.sakuraDesktop?.completeKnock?.();
    };

    const startKnockGesture = () => {
      const wave = motionsById.get("wave");
      if (!wave) {
        pendingKnock = true;
        return false;
      }

      pendingKnock = false;
      knockCyclesCompleted = 0;
      console.warn(
        "No dedicated knock VRMA is available. Using the supported Wave clip for three repeated knock-like taps.",
      );
      return playMotion(wave, transitionDurationRef.current, 3);
    };

    const handleMotionLoop = (event: {
      action: THREE.AnimationAction;
      loopDelta: number;
    }) => {
      if (!knockInProgress || event.action !== activeAction) return;

      knockCyclesCompleted += event.loopDelta;
      if (knockCyclesCompleted >= 3) return;

      console.info(
        `Furina knock-like Wave cycle ${knockCyclesCompleted} of 3 completed; pausing before the next cycle.`,
      );
      event.action.paused = true;
      knockPauseTimer = window.setTimeout(() => {
        knockPauseTimer = null;
        if (knockInProgress && activeAction === event.action) {
          event.action.paused = false;
        }
      }, 180);
    };

    const handleGesture = (gesture: string) => {
      if (knockInProgress && gesture !== "knock") return;

      const aliases: Record<string, string> = {
        greeting: "wave",
        hello: "wave",
        bow: "bow",
        talking: "talking",
        pointing: "pointing",
        presenting: "presenting",
        curious: "handbehindhead",
        wave: "wave",
        idle: "idle",
        knock: "knock",
      };

      const id = aliases[gesture] ?? gesture;
      if (id === "knock") {
        handleKnock();
        return;
      }
      if (id === "idle") {
        playIdleMotion();
      } else {
        playMotionById(id);
      }
    };

    const handleEmotion = (event: Event) => {
      const emotion = (event as CustomEvent<string>).detail;
      if (
        emotion === "neutral" ||
        EMOTION_NAMES.includes(emotion as (typeof EMOTION_NAMES)[number])
      ) {
        setEmotion(emotion as Emotion);
        const token = behaviorController.beginReaction(35);
        if (token !== null) {
          if (reactionTimer !== null) {
            window.clearTimeout(reactionTimer);
          }
          reactionBehaviorToken = token;
          reactionTimer = window.setTimeout(() => {
            reactionTimer = null;
            if (reactionBehaviorToken === token) {
              behaviorController.finishTemporary(token);
              reactionBehaviorToken = null;
            }
          }, 1400);
        }
      }
    };

    const handleKnock = () => {
      if (knockInProgress) return;
      if (reactionTimer !== null) {
        window.clearTimeout(reactionTimer);
        reactionTimer = null;
      }
      reactionBehaviorToken = null;
      activeBehaviorToken = null;
      behaviorController.cancelTemporary();
      knockInProgress = true;
      setEmotion("surprised");
      if (!startKnockGesture() && !pendingKnock) {
        finishKnock();
      }
    };

    const handleGestureEvent = (event: Event) => {
      const gesture = (event as CustomEvent<string>).detail;
      if (typeof gesture === "string") handleGesture(gesture);
    };

    const handlePlayMotionEvent = (event: Event) => {
      const motionId = (event as CustomEvent<string>).detail;
      if (knockInProgress) return;
      if (typeof motionId !== "string") return;
      if (!motionManifestLoaded) {
        pendingMotionId = motionId;
        return;
      }
      playMotionById(motionId);
    };

    const unsubscribeKnock = window.sakuraDesktop?.onKnock?.(handleKnock);
    window.addEventListener("Lumi:emotion", handleEmotion);
    window.addEventListener("Lumi:gesture", handleGestureEvent);
    window.addEventListener("Lumi:play-motion", handlePlayMotionEvent);

    const loadMotion = async (definition: MotionDefinition) => {
      const url = new URL(definition.source, window.location.origin);
      if (url.origin !== window.location.origin) {
        throw new Error("Motion sources must be local files served by this app.");
      }

      const loader = new GLTFLoader();
      loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
      const gltf = await loader.loadAsync(url.href);

      try {
        if (disposed) return;
        const animations = gltf.userData.vrmAnimations as
          | VRMAnimation[]
          | undefined;
        if (!animations?.length) {
          throw new Error(
            "No VRMC_vrm_animation data was recognized by the installed loader.",
          );
        }
        if (animations.length !== 1) {
          throw new Error(
            `Expected one VRMA animation, received ${animations.length}.`,
          );
        }

        const animation = animations[0];
        const sourceTracks = [
          ...Array.from(animation.humanoidTracks.rotation, ([bone, track]) => ({
            bone,
            path: "rotation",
            values: track.values,
            isQuaternion: true,
          })),
          ...Array.from(
            animation.humanoidTracks.translation,
            ([bone, track]) => ({
              bone,
              path: "translation",
              values: track.values,
              isQuaternion: false,
            }),
          ),
        ];
        const expectedTracks = sourceTracks.length;
        if (expectedTracks === 0) {
          throw new Error("The file contains no humanoid bone animation tracks.");
        }

        if (!vrm) throw new Error("The Furina VRM is not ready for retargeting.");

        const retargetedTracks: string[] = [];
        const skippedTracks: string[] = [];
        const missingBones = new Set<string>();
        const invalidValues: string[] = [];

        for (const track of sourceTracks) {
          const trackId = `${track.bone}.${track.path}`;
          if (vrm.humanoid.getNormalizedBoneNode(track.bone) == null) {
            const canSafelyMergeWithChest =
              track.bone === "upperChest" &&
              track.path === "rotation" &&
              vrm.humanoid.getNormalizedBoneNode("chest") !== null &&
              animation.humanoidTracks.rotation.has("chest");
            skippedTracks.push(
              canSafelyMergeWithChest
                ? `${trackId} (not merged into chest.rotation: chest already has its own track, and the source bone-local frames differ)`
                : `${trackId} (no compatible target bone)`,
            );
            missingBones.add(track.bone);
            continue;
          }

          retargetedTracks.push(trackId);
          const values = track.values;
          if (Array.from(values).some((value) => !Number.isFinite(value))) {
            invalidValues.push(`${trackId} contains non-finite values`);
            continue;
          }

          if (track.isQuaternion) {
            for (let index = 0; index < values.length; index += 4) {
              const quaternion = Array.from(values.slice(index, index + 4));
              const magnitude = Math.hypot(...quaternion);
              if (
                quaternion.length !== 4 ||
                !Number.isFinite(magnitude) ||
                magnitude < 1e-8 ||
                Math.abs(magnitude - 1) > 1e-3
              ) {
                invalidValues.push(
                  `${trackId} has an invalid quaternion at key ${index / 4}`,
                );
              }
            }
          }
        }

        if (invalidValues.length > 0) {
          throw new Error(invalidValues.join("; "));
        }

        const clip = createVRMAnimationClip(animation, vrm);
        if (clip.tracks.length === 0 || retargetedTracks.length === 0) {
          throw new Error(
            "The animation has no humanoid tracks that can be retargeted to Furina.",
          );
        }

        const trackNames = clip.tracks.map((track) => track.name);
        const duplicateTracks = trackNames.filter(
          (name, index) => trackNames.indexOf(name) !== index,
        );
        if (duplicateTracks.length > 0) {
          throw new Error(
            `The retargeted clip contains duplicate tracks: ${[...new Set(duplicateTracks)].join(", ")}.`,
          );
        }

        const invalidClipTracks = clip.tracks.filter((track) =>
          Array.from(track.values).some((value) => !Number.isFinite(value)),
        );
        for (const track of invalidClipTracks) {
          invalidValues.push(`${track.name} contains non-finite values`);
        }

        for (const track of clip.tracks) {
          if (track.ValueTypeName !== "quaternion") continue;

          for (let index = 0; index < track.values.length; index += 4) {
            const quaternion = Array.from(track.values.slice(index, index + 4));
            const magnitude = Math.hypot(...quaternion);
            if (
              quaternion.length !== 4 ||
              !Number.isFinite(magnitude) ||
              magnitude < 1e-8 ||
              Math.abs(magnitude - 1) > 1e-3
            ) {
              invalidValues.push(
                `${track.name} has an invalid retargeted quaternion at key ${index / 4}`,
              );
            }
          }
        }

        if (invalidValues.length > 0) {
          throw new Error(invalidValues.join("; "));
        }

        if (clip.tracks.length < retargetedTracks.length) {
          throw new Error(
            `Only ${clip.tracks.length} tracks were generated for ${retargetedTracks.length} mapped humanoid tracks.`,
          );
        }

        const loadedMotion = {
          definition,
          clip,
          trackLayout: getTrackLayout(clip),
        };
        motionsById.set(definition.id, loadedMotion);
        if (AUTONOMOUS_GESTURE_IDS.includes(definition.id)) {
          autonomousLog(
            "motion load",
            `Autonomous motion "${definition.id}" loaded successfully (${retargetedTracks.length}/${expectedTracks} retargeted tracks).`,
          );
        }
        const state: MotionLoadState =
          skippedTracks.length > 0 ? "partial" : "ready";
        const remappedTracks: string[] = [];
        updateMotionDebugItem(definition.id, {
          state,
          message: `Retargeted ${retargetedTracks.length}/${expectedTracks} source humanoid tracks.`,
          trackCount: clip.tracks.length,
          retargetedTracks,
          remappedTracks,
          skippedTracks,
          missingBones: [...missingBones],
          duplicateTracks,
          invalidValues,
        });

        console.info("Furina VRMA ready:", {
          id: definition.id,
          source: definition.source,
          duration: clip.duration,
          sourceHumanoidTrackCount: expectedTracks,
          retargetedHumanoidTracks: retargetedTracks,
          safelyRemappedHumanoidTracks: remappedTracks,
          intentionallySkippedHumanoidTracks: skippedTracks,
          missingHumanoidBones: [...missingBones],
          duplicateTracks,
          invalidValues,
          clipTrackCount: clip.tracks.length,
        });
      } finally {
        VRMUtils.deepDispose(gltf.scene);
      }
    };

    const loadMotionManifest = async () => {
      const response = await fetch("/motions/manifest.json");
      if (!response.ok) {
        throw new Error(
          `Motion manifest request failed with HTTP ${response.status}.`,
        );
      }

      const value: unknown = await response.json();
      if (!isMotionManifest(value)) {
        throw new Error(
          "Motion manifest entries must have unique id, label, local source, and optional loop fields.",
        );
      }

      const definitions = value;
      motionDefinitionsById.clear();
      for (const definition of definitions) {
        motionDefinitionsById.set(definition.id, definition);
      }
      if (!disposed) {
        setMotionDebugItems(
          definitions.map((definition) => ({
            ...definition,
            state: "loading",
            message: "Loading and retargeting...",
            trackCount: 0,
            retargetedTracks: [],
            remappedTracks: [],
            skippedTracks: [],
            missingBones: [],
            duplicateTracks: [],
            invalidValues: [],
          })),
        );
      }

      await Promise.all(
        definitions.map(async (definition) => {
          try {
            await loadMotion(definition);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            console.error(
              `Furina motion "${definition.id}" failed (${definition.source}):`,
              error,
            );
            if (AUTONOMOUS_GESTURE_IDS.includes(definition.id)) {
              autonomousLog(
                "motion load",
                `Autonomous motion "${definition.id}" FAILED: ${message}`,
              );
            }
            updateMotionDebugItem(definition.id, {
              state: "failed",
              message,
              invalidValues: [message],
            });
          }
        }),
      );

      if (disposed) return;
      motionManifestLoaded = true;

      const loadedCount = motionsById.size;
      const autonomousLoaded = AUTONOMOUS_GESTURE_IDS.filter((id) =>
        motionsById.has(id),
      );
      autonomousLog(
        "manifest",
        `Motion manifest loaded: ${loadedCount} motions total, ${autonomousLoaded.length}/${AUTONOMOUS_GESTURE_IDS.length} autonomous gestures available (${autonomousLoaded.join(", ")}).`,
      );

      if (motionsById.has("idle")) {
        playIdleMotion();
      } else {
        console.warn(
          "No usable idle VRMA is available. Furina will remain in her imported rest pose until another loaded motion is triggered.",
        );
      }

      if (pendingKnock && !startKnockGesture()) {
        console.warn("Knock gesture could not start because Wave did not load.");
        finishKnock();
      } else if (pendingMotionId !== null) {
        const motionId = pendingMotionId;
        pendingMotionId = null;
        playMotionById(motionId);
      }
    };

    const loadModel = async () => {
      const loader = new GLTFLoader();
      loader.register((parser) => new VRMLoaderPlugin(parser));
      loader.register((parser) => new VRMAnimationLoaderPlugin(parser));

      try {
        const gltf = await loader.loadAsync("/models/furina.vrm");
        if (disposed) {
          VRMUtils.deepDispose(gltf.scene);
          return;
        }

        const loadedVrm = gltf.userData.vrm as VRM | undefined;
        if (!loadedVrm) {
          throw new Error("The file did not contain a readable VRM avatar.");
        }

        vrm = loadedVrm;
        if (vrm.meta.metaVersion === "0") {
          VRMUtils.rotateVRM0(vrm);
        }

        scene.add(vrm.scene);
        vrm.scene.updateMatrixWorld(true);

        const bounds = new THREE.Box3().setFromObject(vrm.scene);
        const size = bounds.getSize(new THREE.Vector3());
        const center = bounds.getCenter(new THREE.Vector3());
        modelHeight = Math.max(size.y, 0.1);
        modelWidth = size.x;
        modelUnitHeight = modelHeight;
        modelUnitWidth = modelWidth;
        modelRootBaseY = vrm.scene.position.y;
        modelRootBaseX = vrm.scene.position.x;
        originalRootY = modelRootBaseY;
        originalRootX = modelRootBaseX;
        modelBaseRotation.copy(vrm.scene.quaternion);
        modelStageCenter.copy(center);
        autonomousLog(
          "vrml load",
          `VRM model loaded (metaVersion=${vrm.meta.metaVersion}, humanoid bones detected).`,
        );

        camera.fov = 30;
        camera.position.set(
          center.x,
          center.y + modelHeight * 0.04,
          center.z + modelHeight * 1.65,
        );
        cameraTarget.set(center.x, center.y + modelHeight * 0.05, center.z);
        camera.lookAt(cameraTarget);
        cameraDirection.copy(camera.position).sub(cameraTarget).normalize();
        camera.updateProjectionMatrix();
        modelBaseCameraDistance = camera.position.distanceTo(cameraTarget);
        updateCameraFraming();
        applyCharacterSettings();
        console.info("Furina 3D roaming bounds:", JSON.stringify({
          viewportAspect: camera.aspect,
          modelWidth: size.x,
          modelHeight,
          cameraDistance: modelViewDistance,
          visibleHalfWidth:
            Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) *
            modelViewDistance *
            camera.aspect,
          maximumRoamOffset,
        }));

        const detectedBones = Object.entries(vrm.humanoid.humanBones)
          .filter((entry) => entry[1] !== undefined)
          .map(([name, bone]) => `${name} (${bone.node.name})`);
        const expressions =
          vrm.expressionManager?.expressions.map(
            (expression) => expression.expressionName,
          ) ?? [];

        for (const name of expressions) {
          availableExpressions.add(name);
          targetExpressions[name] = 0;
          currentExpressions[name] = 0;
        }

        console.info("Furina VRM diagnostics:", {
          version: vrm.meta.metaVersion,
          humanoidBones: detectedBones,
          facialExpressions: expressions,
          embeddedAnimationClipCount: gltf.animations.length,
          embeddedAnimationClipNames: gltf.animations.map(
            (clip, index) => clip.name || `(unnamed ${index + 1})`,
          ),
        });

        if (gltf.animations.length > 0) {
          console.warn(
            "Embedded glTF animation tracks are reported but not played directly. Only clips parsed as VRMA are retargeted automatically.",
          );
        }

        mixer = new THREE.AnimationMixer(vrm.scene);
        mixer.addEventListener("finished", handleMotionFinished);
        mixer.addEventListener("loop", handleMotionLoop);

        const embeddedVrmAnimations = gltf.userData.vrmAnimations as
          | VRMAnimation[]
          | undefined;
        if (embeddedVrmAnimations?.length) {
          const embeddedClip = createVRMAnimationClip(
            embeddedVrmAnimations[0],
            vrm,
          );
          if (embeddedClip.tracks.length > 0) {
            const definition: MotionDefinition = {
              id: "embedded-motion",
              label: gltf.animations[0]?.name || "Embedded motion",
              source: "/models/furina.vrm",
              loop: false,
              category: "interaction",
              priority: 40,
              returnBehavior: "idle",
              fallbackBehavior: null,
            };
            motionsById.set(definition.id, {
              definition,
              clip: embeddedClip,
              trackLayout: getTrackLayout(embeddedClip),
            });
          }
        }

        setEmotion(currentEmotion);
        setStatus("");

        try {
          await loadMotionManifest();
        } catch (error) {
          motionManifestLoaded = true;
          console.error("Furina motion manifest failed to load:", error);
          console.warn(
            "No configured VRMA motions are available; Furina will preserve her imported rest pose.",
          );
          pendingMotionId = null;
          if (pendingKnock) finishKnock();
        }
      } catch (error) {
        if (disposed) return;

        console.error("Furina VRM failed to load:", error);
        setFailed(true);
        setStatus(
          error instanceof Error
            ? `Couldn't load Furina: ${error.message}`
            : "Couldn't load Furina. Check the console for details.",
        );
        setMotionDebugItems((items) =>
          items.map((item) => ({
            ...item,
            state: "failed",
            message: "Cannot retarget until Furina's VRM has loaded.",
            invalidValues: ["Cannot retarget until Furina's VRM has loaded."],
          })),
        );
      }
    };

    void loadModel();

    const beginRoam = () => {
      const walking = motionsById.get("walking");
      if (!walking || !vrm) {
        roamWaitRemaining = 5;
        return;
      }

      if (activeMotion?.definition.id !== "idle") {
        roamWaitRemaining = 1;
        return;
      }

      if (maximumRoamOffset < modelHeight * 0.035) {
        if (!warnNoRoamSpace) {
          console.warn(
            "Furina has no safe horizontal roam space inside the current 3D viewport.",
          );
          warnNoRoamSpace = true;
        }
        roamWaitRemaining = 6;
        return;
      }

      const currentX = vrm.scene.position.x;
      const leftTarget = originalRootX - maximumRoamOffset;
      const rightTarget = originalRootX + maximumRoamOffset;
      const candidates = [leftTarget, rightTarget].filter(
        (target) => Math.abs(target - currentX) >= modelHeight * 0.04,
      );

      if (candidates.length === 0) {
        roamWaitRemaining = 3;
        return;
      }

      roamTargetX = candidates[Math.floor(Math.random() * candidates.length)];
      roamStartX = currentX;
      const direction = Math.sign(roamTargetX - roamStartX);
      const turn = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(0, 1, 0),
        direction * Math.PI * 0.5,
      );
      roamStartRotation.copy(vrm.scene.quaternion);
      roamTargetRotation.copy(originalRootRotation).multiply(turn);
      roamDuration = THREE.MathUtils.clamp(
        Math.abs(roamTargetX - roamStartX) /
          (modelHeight * characterSettingsRef.current.walkingSpeed),
        1.2,
        3.4,
      );
      roamElapsed = 0;

      if (playMotion(walking, transitionDurationRef.current)) {
        roamPhase = "starting";
        console.info("Furina local roaming started:", JSON.stringify({
          fromX: roamStartX,
          toX: roamTargetX,
          durationSeconds: roamDuration,
        }));
      } else {
        roamWaitRemaining = 4;
      }
    };

    const stopRoaming = () => {
      if (roamPhase === "waiting" || roamPhase === "stopping") return;

      roamPhase = "stopping";
      roamStopElapsed = 0;
      behaviorController.setBase("idle");
      if (vrm) roamStartRotation.copy(vrm.scene.quaternion);
      if (activeMotion?.definition.id === "walking") {
        playIdleMotion(returnTransitionDurationRef.current);
      }
    };

    const scheduleAutonomousGesture = () => {
      autonomousWaitRemaining = nextPersonalityWait(personalityModeRef.current);
      autonomousScheduled = true;
      autonomousLog(
        "schedule",
        `Next autonomous gesture in ${autonomousWaitRemaining.toFixed(1)}s.`,
      );
    };

    const cancelAutonomousGesture = (reason?: string) => {
      autonomousScheduled = false;
      autonomousWaitRemaining = 0;
      if (reason) autonomousLog("cancel", reason);
    };

    const playAutonomousGesture = () => {
      if (!autonomousBehaviorEnabledRef.current) return;
      if (knockInProgress) {
        cancelAutonomousGesture("Blocked: knock in progress.");
        return;
      }

      const eligible = AUTONOMOUS_GESTURE_IDS.filter((id) =>
        motionsById.has(id),
      );

      if (eligible.length === 0) {
        autonomousLog(
          "eligibility",
          "No eligible autonomous motions loaded (wave/presenting/openarms).",
        );
        cancelAutonomousGesture();
        return;
      }

      autonomousLog(
        "eligibility",
        `Eligible loaded motions: ${eligible.join(", ")}.`,
      );

      const id = chooseGesture(eligible, recentAutonomousGestures, personalityModeRef.current);
      if (!id) return;
      const motion = motionsById.get(id);
      if (!motion) return;

      if (!behaviorController.acceptsMotion(motion.definition)) {
        autonomousLog(
          "blocked",
          `Motion "${motion.definition.label}" blocked by active behavior priority.`,
        );
        scheduleAutonomousGesture();
        return;
      }

      const started = playMotion(motion, transitionDurationRef.current);
      if (!started) {
        autonomousLog("blocked", `Motion "${motion.definition.label}" failed to start.`);
        scheduleAutonomousGesture();
      } else {
        recentAutonomousGestures.push(id);
        while (recentAutonomousGestures.length > 4) recentAutonomousGestures.shift();
        autonomousLog("start", `Playing autonomous gesture "${motion.definition.label}" (${personalityModeRef.current}).`);
      }
    };

    const updateAutonomous = (delta: number) => {
      if (!autonomousBehaviorEnabledRef.current) {
        cancelAutonomousGesture("Disabled by toggle.");
        return;
      }

      if (
        knockInProgress ||
        roamPhase !== "waiting" ||
        activeMotion?.definition.id !== "idle"
      ) {
        return;
      }

      if (!autonomousScheduled) {
        scheduleAutonomousGesture();
        return;
      }

      autonomousWaitRemaining -= delta;
      if (autonomousWaitRemaining <= 0) {
        autonomousScheduled = false;
        autonomousWaitRemaining = 0;
        autonomousLog("expire", "Autonomous wait expired; selecting a gesture.");
        playAutonomousGesture();
      }
    };

    const updateRoaming = (delta: number) => {
      if (!vrm) return;
      behaviorController.setPaused(!roamingEnabledRef.current);

      if (roamingEnabledRef.current && !loggedRoamingReady) {
        loggedRoamingReady = true;
        console.info("Furina roaming controller ready:", JSON.stringify({
          phase: roamPhase,
          activeMotion: activeMotion?.definition.id ?? null,
          waitingSeconds: roamWaitRemaining,
          maximumRoamOffset,
          knockInProgress,
        }));
      }

      if (!roamingEnabledRef.current || knockInProgress) {
        stopRoaming();
      }

      if (roamPhase === "waiting") {
        if (
          roamingEnabledRef.current &&
          !knockInProgress &&
          activeMotion?.definition.id === "idle"
        ) {
          roamWaitRemaining -= delta;
          if (roamWaitRemaining <= 0) beginRoam();
        }
        return;
      }

      if (roamPhase === "starting") {
        if (
          !roamingEnabledRef.current ||
          knockInProgress ||
          activeMotion?.definition.id !== "walking"
        ) {
          stopRoaming();
          return;
        }

        roamElapsed += delta;
        vrm.scene.quaternion
          .copy(roamStartRotation)
          .slerp(roamTargetRotation, smoothStep(roamElapsed / 0.4));
        if (!transition) {
          roamPhase = "moving";
          roamElapsed = 0;
        }
        return;
      }

      if (roamPhase === "moving") {
        if (
          !roamingEnabledRef.current ||
          knockInProgress ||
          activeMotion?.definition.id !== "walking"
        ) {
          stopRoaming();
          return;
        }

        roamElapsed = Math.min(roamElapsed + delta, roamDuration);
        const progress = smoothStep(roamElapsed / roamDuration);
        vrm.scene.position.x =
          roamStartX + (roamTargetX - roamStartX) * progress;
        vrm.scene.quaternion
          .copy(roamStartRotation)
          .slerp(roamTargetRotation, progress);

        if (progress >= 1) {
          console.info("Furina local roaming reached its destination.");
          stopRoaming();
        }
        return;
      }

      if (roamPhase === "stopping") {
        roamStopElapsed += delta;
        vrm.scene.quaternion
          .copy(roamStartRotation)
          .slerp(originalRootRotation, smoothStep(roamStopElapsed / 0.4));
        if (roamStopElapsed >= 0.4) {
          vrm.scene.quaternion.copy(originalRootRotation);
          roamPhase = "waiting";
          roamWaitRemaining = 3 + Math.random() * 3;
        }
      }
    };

    const animate = (time: number) => {
      if (disposed) return;

      const seconds = time / 1000;
      const delta =
        previousTime === 0 ? 0 : Math.min((time - previousTime) / 1000, 0.05);
      previousTime = time;

      if (vrm) {
        applyCharacterSettings();

        if (transition) {
          transition.elapsed = Math.min(
            transition.elapsed + delta,
            transition.duration,
          );
          const progress = smoothStep(
            transition.elapsed / transition.duration,
          );

          for (const [source, initialWeight] of transition.from) {
            const weight = initialWeight * (1 - progress);
            source.setEffectiveWeight(weight);
            if (weight > 0.0001) controlledActions.set(source, weight);
            else controlledActions.delete(source);
          }

          transition.to.setEffectiveWeight(progress);
          controlledActions.set(transition.to, progress);

          if (progress >= 1) {
            for (const source of transition.from.keys()) {
              source.stop();
              controlledActions.delete(source);
            }
            transition.to.setEffectiveWeight(1);
            controlledActions = new Map([[transition.to, 1]]);
            transition = null;
          }
        }

        const rootXBeforeMixer = vrm.scene.position.x;
        mixer?.update(delta);
        const rootXAfterMixer = vrm.scene.position.x;
        updateRoaming(delta);
        updateAutonomous(delta);
        const rootXAfterRoaming = vrm.scene.position.x;

        if (SHOW_MOTION_DEBUG && seconds - lastRoamDiagnosticAt >= 0.25) {
          lastRoamDiagnosticAt = seconds;
          const phase =
            roamingEnabledRef.current && roamPhase !== "waiting"
              ? roamPhase
              : roamingEnabledRef.current
                ? "enabled Â· waiting"
                : "paused";
          const mixerDelta = rootXAfterMixer - rootXBeforeMixer;
          const mixerStatus =
            Math.abs(mixerDelta) > 0.00001
              ? `mixer changed root X by ${mixerDelta.toFixed(4)}`
              : "mixer left root X unchanged";

          if (Math.abs(mixerDelta) > 0.00001) {
            console.warn(
              "Furina VRM scene root changed during mixer update:",
              {
                beforeMixerX: rootXBeforeMixer,
                afterMixerX: rootXAfterMixer,
                activeMotion: activeMotion?.definition.id ?? null,
              },
            );
          }

          if (roamDiagnosticsRef.current) {
            roamDiagnosticsRef.current.textContent =
              `Behavior ${behaviorController.current} Â· roaming ${phase} Â· ` +
              `motion ${activeMotion?.definition.id ?? "none"} Â· ` +
              `root X ${rootXBeforeMixer.toFixed(3)} â†’ mixer ${rootXAfterMixer.toFixed(3)} â†’ ` +
              `movement ${rootXAfterRoaming.toFixed(3)} Â· ` +
              `${mixerStatus} Â· limit Â±${maximumRoamOffset.toFixed(3)}`;
          }
        }

        if (!activeAction) {
          const idleBob = Math.sin(seconds * 1.35) * modelHeight * 0.003;
          vrm.scene.position.y = originalRootY + idleBob;
        } else {
          vrm.scene.position.y = originalRootY;
        }

        const expressionEase = 1 - Math.exp(-delta * 6);
        for (const name of EMOTION_NAMES) {
          if (!availableExpressions.has(name)) continue;

          const trackName = vrm.expressionManager?.getExpressionTrackName(name);
          const controlledByMotion =
            trackName !== null &&
            trackName !== undefined &&
            activeMotion?.clip.tracks.some(
              (track) =>
                track.name === trackName ||
                track.name.startsWith(`${trackName}.`),
            );

          if (controlledByMotion) continue;

          currentExpressions[name] +=
            ((targetExpressions[name] ?? 0) - currentExpressions[name]) *
            expressionEase;
          vrm.expressionManager?.setValue(name, currentExpressions[name]);
        }

        if (availableExpressions.has("blink")) {
          const blinkTrackName =
            vrm.expressionManager?.getExpressionTrackName("blink");
          const blinkControlledByMotion =
            blinkTrackName !== null &&
            blinkTrackName !== undefined &&
            activeMotion?.clip.tracks.some(
              (track) =>
                track.name === blinkTrackName ||
                track.name.startsWith(`${blinkTrackName}.`),
            );

          if (!blinkControlledByMotion) {
            if (blinkStartedAt < 0 && seconds >= nextBlinkAt) {
              blinkStartedAt = seconds;
            }

            let blink = 0;
            if (blinkStartedAt >= 0) {
              const elapsed = seconds - blinkStartedAt;
              const blinkDuration = 0.14;
              if (elapsed < blinkDuration) {
                blink = Math.sin((elapsed / blinkDuration) * Math.PI);
              } else {
                blinkStartedAt = -1;
                nextBlinkAt = seconds + 3.2 + Math.random() * 2.6;
              }
            }
            vrm.expressionManager?.setValue("blink", blink);
          }
        }

        vrm.update(delta);
      }

      renderer.render(scene, camera);
      reportCharacterGeometry(time);
      frameId = window.requestAnimationFrame(animate);
    };

    frameId = window.requestAnimationFrame(animate);

    return () => {
      disposed = true;
      autonomousLog(
        "unmount",
        "VRMViewer unmounted; autonomous scheduler stopped.",
      );
      if (knockInProgress) {
        knockInProgress = false;
        window.sakuraDesktop?.completeKnock?.();
      }
      if (knockPauseTimer !== null) {
        window.clearTimeout(knockPauseTimer);
        knockPauseTimer = null;
      }
      window.removeEventListener("Lumi:emotion", handleEmotion);
      window.removeEventListener("Lumi:gesture", handleGestureEvent);
      window.removeEventListener("Lumi:play-motion", handlePlayMotionEvent);
      unsubscribeKnock?.();
      renderer.domElement.removeEventListener("click", handleCanvasClick);
      renderer.domElement.removeEventListener(
        "dblclick",
        handleCanvasDoubleClick,
      );
      renderer.domElement.removeEventListener("pointermove", updateCanvasPointer);
      renderer.domElement.removeEventListener("mousemove", updateCanvasPointer);
      renderer.domElement.removeEventListener(
        "pointerdown",
        handleCanvasPointerDown,
      );
      renderer.domElement.removeEventListener(
        "pointerleave",
        handleCanvasPointerLeave,
      );
      onPointerInteractiveRef.current(false);
      onCharacterGeometryChangeRef.current(null);
      window.cancelAnimationFrame(frameId);
      resizeObserver.disconnect();

      if (mixer) {
        mixer.removeEventListener("finished", handleMotionFinished);
        mixer.removeEventListener("loop", handleMotionLoop);
        mixer.stopAllAction();
        mixer.uncacheRoot(mixer.getRoot());
      }

      if (vrm) {
        scene.remove(vrm.scene);
        VRMUtils.deepDispose(vrm.scene);
      }

      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  const stateLabel = (item: MotionDebugItem) => {
    if (item.state === "ready") return `Ready Â· ${item.trackCount} tracks`;
    if (item.state === "partial") return `Partial Â· ${item.message}`;
    if (item.state === "failed") return `Failed Â· ${item.message}`;
    return item.message;
  };

  return (
    <div
      className="Lumi-vrm-viewer"
      ref={hostRef}
      role={SHOW_MOTION_DEBUG ? undefined : "img"}
      aria-label={SHOW_MOTION_DEBUG ? undefined : "Furina 3D avatar"}
    >
      <div className={`Lumi-vrm-status${failed ? " is-error" : ""}`}>
        {status}
      </div>
      {SHOW_MOTION_DEBUG && (
        <section
          aria-label="VRMA motion test panel"
          style={{
            position: "absolute",
            top: 8,
            right: 8,
            zIndex: 30,
            width: 230,
            maxHeight: "70%",
            overflowY: "auto",
            padding: 10,
            borderRadius: 10,
            background: "#201827eF",
            color: "#fff4fb",
            font: "12px Segoe UI, sans-serif",
            pointerEvents: "auto",
          }}
        >
          <strong>VRMA motion test</strong>
          <div
            ref={roamDiagnosticsRef}
            role="status"
            style={{ marginTop: 6, overflowWrap: "anywhere" }}
          >
            Roaming diagnostics waiting for the VRM model...
          </div>
          <label style={{ display: "block", marginTop: 8 }}>
            Transition: {transitionDuration.toFixed(2)} s
            <input
              aria-label="Ordinary transition duration"
              type="range"
              min="0.25"
              max="0.4"
              step="0.01"
              value={transitionDuration}
              onChange={(event) => {
                const value = Number(event.currentTarget.value);
                transitionDurationRef.current = value;
                setTransitionDuration(value);
              }}
              style={{ display: "block", width: "100%" }}
            />
          </label>
          <label style={{ display: "block", marginTop: 6 }}>
            Return to idle: {returnTransitionDuration.toFixed(2)} s
            <input
              aria-label="Gesture return transition duration"
              type="range"
              min="0.4"
              max="0.6"
              step="0.01"
              value={returnTransitionDuration}
              onChange={(event) => {
                const value = Number(event.currentTarget.value);
                returnTransitionDurationRef.current = value;
                setReturnTransitionDuration(value);
              }}
              style={{ display: "block", width: "100%" }}
            />
          </label>
          {failed && (
            <p role="alert">
              The VRM viewer failed to initialize. See the message above and
              check the console for details.
            </p>
          )}
          <button
            type="button"
            disabled={failed}
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent("Lumi:play-motion", { detail: "idle" }),
              )
            }
            style={{ display: "block", margin: "6px 0" }}
          >
            Play idle
          </button>
          {motionDebugItems.map((item) => (
            <div key={item.id} style={{ marginTop: 8 }}>
              <button
                type="button"
                disabled={
                  failed ||
                  item.state === "loading" ||
                  item.state === "failed"
                }
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent("Lumi:play-motion", {
                      detail: item.id,
                    }),
                  )
                }
              >
                Play {item.label}
                {activeMotionId === item.id ? " (playing)" : ""}
              </button>
              <div
                role="status"
                style={{
                  color:
                    item.state === "failed"
                      ? "#ffaaaa"
                      : item.state === "partial"
                        ? "#ffd37f"
                        : "#e6dbea",
                  overflowWrap: "anywhere",
                }}
              >
                {stateLabel(item)}
              </div>
              <div>Successfully retargeted: {item.retargetedTracks.length}</div>
              <div>Safely remapped: {item.remappedTracks.length}</div>
              <div>
                Intentionally skipped: {item.skippedTracks.length}
                {item.skippedTracks.length > 0 && (
                  <ul>
                    {item.skippedTracks.map((track) => (
                      <li key={track}>{track}</li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                Missing/incompatible bones:{" "}
                {item.missingBones.length > 0
                  ? item.missingBones.join(", ")
                  : "none"}
              </div>
              <div>
                Duplicate tracks:{" "}
                {item.duplicateTracks.length > 0
                  ? item.duplicateTracks.join(", ")
                  : "none"}
              </div>
              <div>
                Invalid values/quaternions:{" "}
                {item.invalidValues.length > 0
                  ? item.invalidValues.join(", ")
                  : "none"}
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}


