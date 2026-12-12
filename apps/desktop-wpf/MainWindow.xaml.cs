
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using Fufuu.Wpf.Services;
using Fufuu.Wpf.Pet;
using System.Windows.Interop;
// Explicit WPF aliases avoid conflicts with WinForms/System.Drawing.
using MessageBox = System.Windows.MessageBox;
using Brushes = System.Windows.Media.Brushes;
using Color = System.Windows.Media.Color;
using ColorConverter = System.Windows.Media.ColorConverter;
using HorizontalAlignment = System.Windows.HorizontalAlignment;
using Button = System.Windows.Controls.Button;
using Orientation = System.Windows.Controls.Orientation;
using TextBox = System.Windows.Controls.TextBox;

namespace Fufuu.Wpf;

public partial class MainWindow : Window
{
    private static readonly HttpClient Http = new()
    {
        Timeout = TimeSpan.FromSeconds(60)
    };

    private const string AgentApiHealthEndpoint =
        "http://127.0.0.1:4319/health";

    private const string StorageEndpoint =
        "http://127.0.0.1:4317/api/conversations";

    private const string MemoryEndpoint =
        "http://127.0.0.1:4317/api/memories";

    private const string SavedConversationId = "sakura-main";
    private const string DefaultMood = "neutral";
    private static readonly HashSet<string> SupportedMoods = new(
        ["neutral", "happy", "pout", "shy", "smug", "surprised", "sparkle"],
        StringComparer.Ordinal);

    private const int RecentMessagesForAgent = 30;

    private static readonly TimeSpan VisionMinimumDelay =
        TimeSpan.FromSeconds(8);

    private static readonly TimeSpan VisionMaximumDelay =
        TimeSpan.FromSeconds(12);

    private static readonly TimeSpan VisionRemarkCooldown =
        TimeSpan.FromSeconds(15);

    private readonly List<ChatMessage> _messages = new();
    private readonly List<ConversationInfo> _conversations = new();
    private readonly Dictionary<string, string> _agentSessionIds =
        new(StringComparer.Ordinal);
    private readonly AgentApiClient _agentApi = new();
    private readonly OmniVoiceService _voice = new();
    private DesktopPetWindow? _desktopPetWindow;

    private List<string> _savedMemories = new();

    private ConversationInfo? _activeConversation;
    private string? _activeConversationId;
    private string _activeMood = DefaultMood;

    private bool _isSending;
    private bool _conversationActionBusy;
    private long _conversationGeneration;
    private string? _activeChatPreferenceWarning;
    private bool _historyLoaded;
    private bool _historyLoadFailed;
    private bool _voiceEnabled;
    private bool _isCapturingScreen;
    private bool _isVisionStarting;
    private bool _isClosed;

    private string _voiceLanguage = "auto";
    private string? _pendingScreenshotBase64;

    private long _voiceRequestId;

    private CancellationTokenSource? _visionCancellation;
    private Task? _visionTask;
    private CancellationTokenSource? _chatCancellation;

    private string? _lastVisionFrameHash;
    private string? _lastVisionRemark;
    private DateTime _lastVisionRemarkUtc = DateTime.MinValue;

    private readonly List<AgentSkillInfo> _availableSkills = new();
    private bool _skillSelectionLoading;

    public MainWindow()
    {
        InitializeComponent();

        Loaded += async (_, _) =>
        {
            await LoadMemoriesAsync();

            await LoadConversationAsync();
            await CheckAgentApiAsync();
            await LoadSkillsAsync();

            UpdateVisionButton();
        };

        MessageInput.Focus();
    }

    private void Window_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key == System.Windows.Input.Key.Escape)
        {
            Close();
        }
    }

    // ------------------------------------------------------------
    // Voice
    // ------------------------------------------------------------

    private void VoiceButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        _voiceEnabled = !_voiceEnabled;

        if (_voiceEnabled)
        {
            VoiceButton.Content = "?   Voice: ON";
            FooterStatus.Text = "Voice enabled - OmniVoice";
        }
        else
        {
            Interlocked.Increment(ref _voiceRequestId);
            _voice.Stop();

            VoiceButton.Content = "?   Voice: OFF";
            FooterStatus.Text = "Voice disabled.";
        }
    }


    private async Task SpeakReplyAsync(string text, long voiceId)
    {
        try
        {
            string speechText = PrepareSpeechText(text);

            if (string.IsNullOrWhiteSpace(speechText))
                return;

            await _voice.SpeakAsync(speechText, _voiceLanguage);

            if (!_isClosed &&
                voiceId == Interlocked.Read(ref _voiceRequestId) &&
                _voiceEnabled)
            {
                FooterStatus.Text = "Voice ready - OmniVoice";
            }
        }
        catch (Exception ex)
        {
            if (!_isClosed &&
                voiceId == Interlocked.Read(ref _voiceRequestId) &&
                _voiceEnabled)
            {
                FooterStatus.Text = "Voice error: " + ex.Message;

                System.Diagnostics.Debug.WriteLine(
                    $"Lumi voice failed: {ex}");
            }
        }
    }

    private static string PrepareSpeechText(string text)
    {
        if (string.IsNullOrWhiteSpace(text))
            return string.Empty;

        text = System.Text.RegularExpressions.Regex.Replace(
            text,
            @"\*([^*]+)\*",
            match =>
            {
                string action = match.Groups[1].Value
                    .Trim()
                    .ToLowerInvariant();

                return action switch
                {
                    "chuckles" or "chuckle" => "Heh-heh.",
                    "laughs" or "laugh" => "Ha-ha!",
                    "giggles" or "giggle" => "Hehe.",
                    "sighs" or "sigh" => "Sigh...",
                    "gasps" or "gasp" => "Ah!",
                    "clears throat" => "Ahem.",

                    // Visual actions should not be spoken.
                    "smiles" or "smile" => "",
                    "blushes" or "blush" => "",
                    "looks away" => "",
                    "rolls eyes" => "",
                    "shrugs" or "shrug" => "",
                    "nods" or "nod" => "",

                    // Unknown stage directions are omitted.
                    _ => ""
                };
            },
            System.Text.RegularExpressions.RegexOptions.IgnoreCase
        );

        return text.Trim();
    }


    // ------------------------------------------------------------
    // Memory and personality
    // ------------------------------------------------------------

    private async void MemoriesButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        var window = new MemoryManagerWindow
        {
            Owner = this
        };

        window.ShowDialog();

        await LoadMemoriesAsync();
    }

    private async Task LoadMemoriesAsync()
    {
        try
        {
            using var response = await Http.GetAsync(MemoryEndpoint);
            response.EnsureSuccessStatusCode();

            var json = await response.Content.ReadAsStringAsync();

            if (JsonNode.Parse(json) is not JsonObject store ||
                store["version"]?.GetValue<int>() != 1 ||
                store["memories"] is not JsonArray memories)
            {
                throw new InvalidOperationException(
                    "The memory store has an unexpected format.");
            }

            _savedMemories = memories
                .OfType<JsonObject>()
                .Select(memory =>
                    memory["content"]?.GetValue<string>())
                .Where(content =>
                    !string.IsNullOrWhiteSpace(content))
                .Select(content => content!)
                .ToList();

            FooterStatus.Text =
                $"Loaded {_savedMemories.Count} saved memories.";
        }
        catch (Exception ex)
        {
            _savedMemories = new();

            System.Diagnostics.Debug.WriteLine(
                $"Lumi memory load failed: {ex.Message}");

            FooterStatus.Text =
                "Memory unavailable; continuing without saved memories.";
        }
    }

    // ------------------------------------------------------------
    // Connection
    // ------------------------------------------------------------

    private async Task CheckAgentApiAsync()
    {
        try
        {
            using var response =
                await Http.GetAsync(AgentApiHealthEndpoint);

            ConnectionStatus.Text = response.IsSuccessStatusCode
                ? "Lumi agent API connected"
                : "Lumi agent API responded, but needs attention";

            ConnectionStatus.Foreground =
                response.IsSuccessStatusCode
                    ? Brushes.LightGreen
                    : Brushes.Khaki;
        }
        catch
        {
            ConnectionStatus.Text =
                "Lumi agent API offline - start the agent service";

            ConnectionStatus.Foreground = Brushes.Salmon;
        }
    }

    // ------------------------------------------------------------
    // Persistent conversations
    // ------------------------------------------------------------

    private async Task LoadConversationAsync()
    {
        _historyLoaded = false;
        _historyLoadFailed = false;
        _activeConversation = null;

        try
        {
            using var response = await Http.GetAsync(StorageEndpoint);
            await EnsureStorageSuccessAsync(response);

            if (JsonNode.Parse(await response.Content.ReadAsStringAsync())
                    is not JsonObject store ||
                store["version"]?.GetValue<int>() != 1 ||
                store["conversations"] is not JsonArray conversations)
            {
                throw new InvalidOperationException(
                    "The conversation store has an unexpected format.");
            }

            _conversations.Clear();
            _conversationsById.Clear();
            foreach (var conversation in conversations.OfType<JsonObject>())
            {
                var parsed = ParseConversation(conversation);
                _conversations.Add(parsed);
                _conversationsById[parsed.Id] = parsed;
            }

            string? lastActiveId = null;
            try
            {
                lastActiveId = await ReadLastActiveConversationIdAsync();
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine(
                    $"Lumi active-chat preference load failed: {ex}");
                _activeChatPreferenceWarning =
                    "Last active chat preference unavailable; restoring a saved chat.";
            }

            var selected = _conversations.FirstOrDefault(c =>
                string.Equals(c.Id, lastActiveId, StringComparison.Ordinal))
                ?? _conversations.FirstOrDefault(c =>
                    string.Equals(c.Id, SavedConversationId, StringComparison.Ordinal))
                ?? _conversations
                    .OrderByDescending(c => c.UpdatedAt, StringComparer.Ordinal)
                    .FirstOrDefault();

            if (selected is null)
                selected = await CreateConversationAsync();
            else
                selected = await GetConversationAsync(selected.Id);

            await ActivateConversationAsync(selected);

            _historyLoaded = true;
            _historyLoadFailed = false;
            RefreshConversationList();

            SetFooterStatus(
                $"Loaded {selected.Messages.Count} messages in \"{selected.Title}\" - " +
                $"{_savedMemories.Count} memories");
        }
        catch (Exception ex)
        {
            _historyLoadFailed = true;
            _historyLoaded = false;
            _activeConversation = null;
            _activeConversationId = null;

            FooterStatus.Text =
                "History wasn't loaded. Saved history is protected.";

            MessageBox.Show(
                "Lumi couldn't load the saved conversations. Saving " +
                "has been disabled for this session.\n\n" +
                ex.Message,
                "Conversation History");
        }
    }

    private async Task<ConversationInfo> CreateConversationAsync()
    {
        var now = DateTimeOffset.UtcNow.ToString("O");
        var body = new JsonObject
        {
            ["id"] = Guid.NewGuid().ToString("D"),
            ["title"] = "New chat",
            ["messages"] = new JsonArray(),
            ["createdAt"] = now,
            ["updatedAt"] = now,
            ["mood"] = DefaultMood
        };
        using var request = new HttpRequestMessage(HttpMethod.Post, StorageEndpoint)
        {
            Content = new StringContent(
                body.ToJsonString(),
                Encoding.UTF8,
                "application/json")
        };
        using var response = await Http.SendAsync(request);
        await EnsureStorageSuccessAsync(response);
        var created = ParseConversationResponse(
            await response.Content.ReadAsStringAsync());
        AddOrUpdateConversation(created);
        return created;
    }

    private async Task<ConversationInfo> GetConversationAsync(string id)
    {
        var endpoint = $"{StorageEndpoint}/{Uri.EscapeDataString(id)}";
        using var response = await Http.GetAsync(endpoint);
        await EnsureStorageSuccessAsync(response);
        var conversation = ParseConversationResponse(
            await response.Content.ReadAsStringAsync());
        AddOrUpdateConversation(conversation);
        return conversation;
    }

    private async Task<ConversationInfo> SaveConversationAsync(
        string id,
        IReadOnlyList<ChatMessage> messages,
        string mood)
    {
        if (!_historyLoaded || _historyLoadFailed ||
            !_conversationsById.TryGetValue(id, out var conversation))
        {
            throw new InvalidOperationException(
                "The selected conversation is unavailable. No changes were saved.");
        }

        if (!SupportedMoods.Contains(mood))
            throw new ArgumentOutOfRangeException(nameof(mood));

        var endpoint = $"{StorageEndpoint}/{Uri.EscapeDataString(id)}";
        var messageArray = new JsonArray();
        foreach (var message in messages.Where(m =>
                     m.Role is "user" or "assistant"))
        {
            messageArray.Add(new JsonObject
            {
                ["role"] = message.Role,
                ["content"] = message.Content
            });
        }

        var body = new JsonObject
        {
            ["expectedRevision"] = conversation.Revision,
            ["messages"] = messageArray,
            ["mood"] = mood
        };
        using var request = new HttpRequestMessage(HttpMethod.Put, endpoint)
        {
            Content = new StringContent(
                body.ToJsonString(),
                Encoding.UTF8,
                "application/json")
        };
        using var response = await Http.SendAsync(request);
        await EnsureStorageSuccessAsync(response);
        var saved = ParseConversationResponse(
            await response.Content.ReadAsStringAsync());
        AddOrUpdateConversation(saved);
        return saved;
    }

    private static ConversationInfo ParseConversationResponse(string json)
    {
        if (JsonNode.Parse(json) is not JsonObject response ||
            response["conversation"] is not JsonObject conversation)
        {
            throw new InvalidOperationException(
                "Storage returned an invalid conversation response.");
        }
        return ParseConversation(conversation);
    }

    private static async Task EnsureStorageSuccessAsync(
        HttpResponseMessage response)
    {
        if (response.IsSuccessStatusCode)
            return;

        var body = await response.Content.ReadAsStringAsync();
        string? message = null;
        try
        {
            if (JsonNode.Parse(body) is JsonObject errorBody)
                message = ReadOptionalString(errorBody, "error");
        }
        catch (JsonException)
        {
        }

        throw new HttpRequestException(
            message ??
            $"Storage server returned HTTP {(int)response.StatusCode} ({response.ReasonPhrase}).",
            null,
            response.StatusCode);
    }

    private static ConversationInfo ParseConversation(JsonObject value)
    {
        var id = value["id"]?.GetValue<string>();
        if (string.IsNullOrWhiteSpace(id))
            throw new InvalidOperationException(
                "Storage returned a conversation without an ID.");

        var messages = new List<ChatMessage>();
        if (value["messages"] is JsonArray savedMessages)
        {
            foreach (var item in savedMessages.OfType<JsonObject>())
            {
                var role = ReadOptionalString(item, "role");
                var content = ReadOptionalString(item, "content");
                if (role is "user" or "assistant" && content is not null)
                    messages.Add(new ChatMessage(role, content));
            }
        }

        var mood = ReadOptionalString(value, "mood") ?? DefaultMood;
        if (!SupportedMoods.Contains(mood))
            mood = DefaultMood;

        return new ConversationInfo
        {
            Id = id,
            Title = ReadOptionalString(value, "title") ?? "Lumi",
            Messages = messages,
            Mood = mood,
            Revision = value["revision"]?.GetValue<int>() ?? 0,
            CreatedAt = ReadOptionalString(value, "createdAt") ?? "",
            UpdatedAt = ReadOptionalString(value, "updatedAt") ?? "",
            Summary = ReadOptionalString(value, "summary"),
            Instructions = ReadOptionalString(value, "instructions"),
            ManualSkillId = ReadOptionalString(value, "manualSkillId")
        };
    }

    private static string? ReadOptionalString(JsonObject value, string name) =>
        value[name] is JsonValue jsonValue &&
        jsonValue.TryGetValue<string>(out var result)
            ? result
            : null;

    private readonly Dictionary<string, ConversationInfo> _conversationsById =
        new(StringComparer.Ordinal);

    private void AddOrUpdateConversation(ConversationInfo conversation)
    {
        _conversationsById[conversation.Id] = conversation;
        if (_activeConversationId == conversation.Id)
            _activeConversation = conversation;
        var index = _conversations.FindIndex(item => item.Id == conversation.Id);
        if (index < 0)
            _conversations.Insert(0, conversation);
        else
            _conversations[index] = conversation;
        RefreshConversationList();
    }

    private async Task ActivateConversationAsync(ConversationInfo conversation)
    {
        Interlocked.Increment(ref _conversationGeneration);
        Interlocked.Increment(ref _voiceRequestId);
        _voice.Stop();
        _activeConversation = conversation;
        _activeConversationId = conversation.Id;
        _activeMood = conversation.Mood;
        _messages.Clear();
        _messages.AddRange(conversation.Messages);
        _pendingScreenshotBase64 = null;

        MessagesPanel.Children.Clear();
        if (_messages.Count == 0)
        {
            AddMessageBubble(
                "Lumi",
                "Oh? You're here. What is it?",
                isUser: false);
        }
        else
        {
            foreach (var message in _messages)
            {
                AddMessageBubble(
                    message.Role == "user" ? "You" : "Lumi",
                    message.Content,
                    isUser: message.Role == "user");
            }
        }

        UpdateActiveConversationUi();
        SetAvatarMood(_activeMood);
        try
        {
            await PersistLastActiveConversationIdAsync(conversation.Id);
            _activeChatPreferenceWarning = null;
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"Lumi active-chat preference save failed: {ex}");
            _activeChatPreferenceWarning =
                "Startup preference couldn't be saved: " + ex.Message;
        }
        GetOrCreateAgentSessionId(conversation.Id);
        _historyLoaded = true;
        _historyLoadFailed = false;
        SelectCurrentSkill();
        MessageInput.Focus();
    }

    private string GetOrCreateAgentSessionId(string conversationId)
    {
        if (_agentSessionIds.TryGetValue(conversationId, out var existing))
            return existing;

        var sessionId = Guid.NewGuid().ToString("D");
        _agentSessionIds.Add(conversationId, sessionId);
        return sessionId;
    }

    private static string ActiveConversationPreferencePath =>
        Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Lumi",
            "desktop-chat-state.json");

    private static async Task<string?> ReadLastActiveConversationIdAsync()
    {
        var path = ActiveConversationPreferencePath;
        if (!File.Exists(path))
            return null;

        var json = await File.ReadAllTextAsync(path);
        if (JsonNode.Parse(json) is not JsonObject state)
            throw new InvalidOperationException(
                "The active-chat preference has an invalid format.");
        return ReadOptionalString(state, "activeConversationId");
    }

    private static async Task PersistLastActiveConversationIdAsync(string id)
    {
        var path = ActiveConversationPreferencePath;
        var directory = Path.GetDirectoryName(path)
            ?? throw new InvalidOperationException(
                "The active-chat preference directory is unavailable.");
        Directory.CreateDirectory(directory);
        var temporaryPath = path + ".tmp";
        await File.WriteAllTextAsync(
            temporaryPath,
            new JsonObject { ["activeConversationId"] = id }.ToJsonString());
        File.Move(temporaryPath, path, overwrite: true);
    }

    private void RefreshConversationList()
    {
        if (ConversationsPanel is null)
            return;

        ConversationsPanel.Children.Clear();
        foreach (var conversation in _conversations
                     .OrderByDescending(item => item.UpdatedAt, StringComparer.Ordinal))
        {
            var selected = conversation.Id == _activeConversationId;
            var item = new Border
            {
                Background = new SolidColorBrush(Color.FromRgb(
                    selected ? (byte)57 : (byte)36,
                    selected ? (byte)43 : (byte)29,
                    selected ? (byte)70 : (byte)48)),
                BorderBrush = new SolidColorBrush(Color.FromRgb(
                    selected ? (byte)115 : (byte)61,
                    selected ? (byte)81 : (byte)47,
                    selected ? (byte)143 : (byte)76)),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(9),
                Padding = new Thickness(7),
                Margin = new Thickness(0, 0, 0, 7)
            };
            var stack = new StackPanel();
            var select = new Button
            {
                Content = conversation.Title,
                Tag = conversation.Id,
                Style = (Style)FindResource("PillButton"),
                HorizontalContentAlignment = HorizontalAlignment.Left,
                Padding = new Thickness(6, 5, 6, 5),
                IsEnabled = !_conversationActionBusy,
                ToolTip = conversation.Title
            };
            select.Click += async (_, _) =>
                await SwitchConversationAsync(conversation.Id);
            stack.Children.Add(select);
            stack.Children.Add(new TextBlock
            {
                Text = $"{conversation.Mood} · {conversation.Messages.Count} messages",
                Foreground = new SolidColorBrush(
                    (Color)ColorConverter.ConvertFromString("#AA9BB8")),
                FontSize = 9,
                Margin = new Thickness(6, 1, 0, 3)
            });

            var actions = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right
            };
            var rename = new Button
            {
                Content = "Rename",
                Tag = conversation.Id,
                Style = (Style)FindResource("PillButton"),
                Padding = new Thickness(6, 3, 6, 3),
                FontSize = 9,
                IsEnabled = !_conversationActionBusy && !_isSending
            };
            rename.Click += async (_, _) =>
                await RenameConversationAsync(conversation.Id);
            var delete = new Button
            {
                Content = "Delete",
                Tag = conversation.Id,
                Style = (Style)FindResource("PillButton"),
                Padding = new Thickness(6, 3, 6, 3),
                FontSize = 9,
                Margin = new Thickness(4, 0, 0, 0),
                IsEnabled = !_conversationActionBusy && !_isSending
            };
            delete.Click += async (_, _) =>
                await DeleteConversationAsync(conversation.Id);
            actions.Children.Add(rename);
            actions.Children.Add(delete);
            stack.Children.Add(actions);
            item.Child = stack;
            ConversationsPanel.Children.Add(item);
        }

        NewChatButton.IsEnabled =
            _historyLoaded && !_historyLoadFailed && !_conversationActionBusy;
        SendButton.IsEnabled =
            _historyLoaded && !_historyLoadFailed &&
            !_conversationActionBusy && !_isSending;
        ClearConversationButton.IsEnabled =
            _activeConversationId is not null &&
            !_conversationActionBusy &&
            !_isSending;
    }

    private void UpdateActiveConversationUi()
    {
        ActiveConversationTitle.Text =
            _activeConversation?.Title ?? "No conversation selected";
        ActiveMoodText.Text = $"Mood · {_activeMood}";
        RefreshConversationList();
    }

    // ------------------------------------------------------------
    // Skills (manual selection mirrors the shared conversation record)
    // ------------------------------------------------------------

    private async Task LoadSkillsAsync()
    {
        try
        {
            var skills = await _agentApi.GetSkillsAsync("wpf");

            _availableSkills.Clear();
            _availableSkills.AddRange(skills);

            _skillSelectionLoading = true;
            try
            {
                SkillSelector.Items.Clear();
                SkillSelector.Items.Add(new SkillChoice(null, "Automatic"));
                foreach (var skill in _availableSkills)
                    SkillSelector.Items.Add(new SkillChoice(skill.Id, skill.Name));
            }
            finally
            {
                _skillSelectionLoading = false;
            }

            SelectCurrentSkill();
        }
        catch (Exception ex)
        {
            _skillSelectionLoading = false;
            ActiveSkillStatus.Text = "Skills unavailable";
            System.Diagnostics.Debug.WriteLine($"Lumi skill list failed: {ex}");
        }
    }

    // Shows the stored choice. A stored id the server no longer offers stays
    // visible as unavailable rather than silently reverting to Automatic.
    private void SelectCurrentSkill()
    {
        if (SkillSelector.Items.Count == 0)
            return;

        var desired = _activeConversation?.ManualSkillId;
        _skillSelectionLoading = true;
        try
        {
            var match = SkillSelector.Items
                .OfType<SkillChoice>()
                .FirstOrDefault(choice =>
                    string.Equals(choice.Id, desired, StringComparison.Ordinal));

            if (desired is not null && match is null)
            {
                var unavailable = new SkillChoice(desired, desired + " (unavailable)");
                SkillSelector.Items.Add(unavailable);
                SkillSelector.SelectedItem = unavailable;
                ActiveSkillStatus.Text = "Active: " + unavailable.Name;
                return;
            }

            SkillSelector.SelectedItem = match ??
                SkillSelector.Items.OfType<SkillChoice>().FirstOrDefault();
            ActiveSkillStatus.Text = desired is null
                ? "Active: Automatic"
                : "Active: " + (match?.Name ?? desired);
        }
        finally
        {
            _skillSelectionLoading = false;
        }
    }

    private async void SkillSelector_SelectionChanged(
        object sender,
        SelectionChangedEventArgs e)
    {
        if (_skillSelectionLoading || _activeConversation is null)
            return;
        if (SkillSelector.SelectedItem is not SkillChoice choice)
            return;

        var conversation = _activeConversation;
        if (string.Equals(
                conversation.ManualSkillId,
                choice.Id,
                StringComparison.Ordinal))
            return;

        try
        {
            var endpoint = $"{StorageEndpoint}/{Uri.EscapeDataString(conversation.Id)}";
            var body = new JsonObject
            {
                ["expectedRevision"] = conversation.Revision,
                // Explicit null clears manual selection back to Automatic.
                ["manualSkillId"] = choice.Id
            };
            // PUT is the targeted conversation update (it applies only the fields
            // present). PATCH on this route is rename-only and rejects this key.
            using var request = new HttpRequestMessage(HttpMethod.Put, endpoint)
            {
                Content = new StringContent(
                    body.ToJsonString(),
                    Encoding.UTF8,
                    "application/json")
            };
            using var response = await Http.SendAsync(request);

            if (response.StatusCode == System.Net.HttpStatusCode.Conflict)
            {
                await ReloadConversationAfterSkillConflictAsync(conversation.Id);
                return;
            }

            await EnsureStorageSuccessAsync(response);
            var saved = ParseConversationResponse(
                await response.Content.ReadAsStringAsync());
            AddOrUpdateConversation(saved);
            if (_activeConversationId == saved.Id)
                _activeConversation = saved;
            SelectCurrentSkill();
            SetFooterStatus(choice.Id is null
                ? "Skill set to Automatic."
                : $"Skill set to \"{choice.Name}\".");
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't change the skill: " + ex.Message;
            SelectCurrentSkill();
        }
    }

    private async Task ReloadConversationAfterSkillConflictAsync(string id)
    {
        try
        {
            var latest = await GetConversationAsync(id);
            AddOrUpdateConversation(latest);
            if (_activeConversationId == id)
                _activeConversation = latest;
            SelectCurrentSkill();
            FooterStatus.Text =
                "This chat changed in another window - the skill was reloaded.";
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't reload this chat: " + ex.Message;
            SelectCurrentSkill();
        }
    }

    private sealed record SkillChoice(string? Id, string Name)
    {
        public override string ToString() => Name;
    }

    private void SetFooterStatus(string message)
    {
        FooterStatus.Text = _activeChatPreferenceWarning is null
            ? message
            : $"{message} ({_activeChatPreferenceWarning})";
    }

    private void SetAvatarMood(string mood)
    {
        if (!SupportedMoods.Contains(mood))
            mood = DefaultMood;

        _activeMood = mood;
        if (_activeConversation is not null)
            _activeConversation.Mood = mood;
        ActiveMoodText.Text = $"Mood · {mood}";
        DesktopPetWindow.Instance?.SetEmotion(mood);
    }

    private bool IsCurrentConversation(string id, long generation) =>
        string.Equals(id, _activeConversationId, StringComparison.Ordinal) &&
        generation == Interlocked.Read(ref _conversationGeneration);

    private async Task SwitchConversationAsync(string id)
    {
        if (_conversationActionBusy ||
            string.Equals(id, _activeConversationId, StringComparison.Ordinal))
            return;

        _conversationActionBusy = true;
        RefreshConversationList();
        try
        {
            _chatCancellation?.Cancel();
            var selected = await GetConversationAsync(id);
            await ActivateConversationAsync(selected);
            SetFooterStatus($"Opened \"{selected.Title}\".");
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't switch chats: " + ex.Message;
        }
        finally
        {
            _conversationActionBusy = false;
            RefreshConversationList();
        }
    }

    private async Task StartNewConversationAsync()
    {
        if (_conversationActionBusy || !_historyLoaded || _historyLoadFailed)
            return;

        _conversationActionBusy = true;
        RefreshConversationList();
        try
        {
            _chatCancellation?.Cancel();
            var created = await CreateConversationAsync();
            await ActivateConversationAsync(created);
            SetFooterStatus("New saved chat created.");
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't create a new chat: " + ex.Message;
        }
        finally
        {
            _conversationActionBusy = false;
            RefreshConversationList();
        }
    }

    private async Task RenameConversationAsync(string id)
    {
        if (_conversationActionBusy || _isSending ||
            !_conversationsById.TryGetValue(id, out var conversation))
            return;

        var title = PromptForConversationTitle(conversation.Title);
        if (string.IsNullOrWhiteSpace(title) ||
            string.Equals(title.Trim(), conversation.Title, StringComparison.Ordinal))
            return;

        _conversationActionBusy = true;
        RefreshConversationList();
        try
        {
            var endpoint = $"{StorageEndpoint}/{Uri.EscapeDataString(id)}";
            var body = new JsonObject
            {
                ["expectedRevision"] = conversation.Revision,
                ["title"] = title.Trim()
            };
            using var request = new HttpRequestMessage(HttpMethod.Patch, endpoint)
            {
                Content = new StringContent(
                    body.ToJsonString(),
                    Encoding.UTF8,
                    "application/json")
            };
            using var response = await Http.SendAsync(request);
            await EnsureStorageSuccessAsync(response);
            var renamed = ParseConversationResponse(
                await response.Content.ReadAsStringAsync());
            AddOrUpdateConversation(renamed);
            if (_activeConversationId == id)
                _activeConversation = renamed;
            FooterStatus.Text = "Chat renamed.";
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't rename this chat: " + ex.Message;
        }
        finally
        {
            _conversationActionBusy = false;
            UpdateActiveConversationUi();
        }
    }

    private async Task ClearConversationAsync()
    {
        if (_conversationActionBusy || _isSending ||
            _activeConversation is null)
            return;
        if (MessageBox.Show(
                this,
                $"Clear only \"{_activeConversation.Title}\" and its conversation context?",
                "Clear Chat",
                MessageBoxButton.YesNo,
                MessageBoxImage.Warning) != MessageBoxResult.Yes)
            return;

        _conversationActionBusy = true;
        RefreshConversationList();
        try
        {
            var id = _activeConversation.Id;
            var endpoint = $"{StorageEndpoint}/{Uri.EscapeDataString(id)}/clear";
            var body = new JsonObject
            {
                ["expectedRevision"] = _activeConversation.Revision
            };
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
            {
                Content = new StringContent(
                    body.ToJsonString(),
                    Encoding.UTF8,
                    "application/json")
            };
            using var response = await Http.SendAsync(request);
            await EnsureStorageSuccessAsync(response);
            var cleared = ParseConversationResponse(
                await response.Content.ReadAsStringAsync());
            AddOrUpdateConversation(cleared);
            await ActivateConversationAsync(cleared);
            SetFooterStatus("Selected chat cleared.");
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't clear this chat: " + ex.Message;
        }
        finally
        {
            _conversationActionBusy = false;
            RefreshConversationList();
        }
    }

    private async Task DeleteConversationAsync(string id)
    {
        if (_conversationActionBusy || _isSending ||
            !_conversationsById.TryGetValue(id, out var conversation))
            return;
        if (MessageBox.Show(
                this,
                $"Delete \"{conversation.Title}\" and its messages? This cannot be undone.",
                "Delete Chat",
                MessageBoxButton.YesNo,
                MessageBoxImage.Warning) != MessageBoxResult.Yes)
            return;

        _conversationActionBusy = true;
        RefreshConversationList();
        try
        {
            var endpoint = $"{StorageEndpoint}/{Uri.EscapeDataString(id)}";
            var body = new JsonObject
            {
                ["expectedRevision"] = conversation.Revision
            };
            using var request = new HttpRequestMessage(HttpMethod.Delete, endpoint)
            {
                Content = new StringContent(
                    body.ToJsonString(),
                    Encoding.UTF8,
                    "application/json")
            };
            using var response = await Http.SendAsync(request);
            await EnsureStorageSuccessAsync(response);

            _conversations.RemoveAll(item => item.Id == id);
            _conversationsById.Remove(id);
            _agentSessionIds.Remove(id);
            if (_activeConversationId == id)
            {
                _activeConversationId = null;
                _activeConversation = null;
                var next = _conversations
                    .OrderByDescending(item => item.UpdatedAt, StringComparer.Ordinal)
                    .FirstOrDefault();
                if (next is null)
                    next = await CreateConversationAsync();
                else
                    next = await GetConversationAsync(next.Id);
                await ActivateConversationAsync(next);
            }
            RefreshConversationList();
            SetFooterStatus("Chat deleted.");
        }
        catch (Exception ex)
        {
            FooterStatus.Text = "Couldn't delete this chat: " + ex.Message;
        }
        finally
        {
            _conversationActionBusy = false;
            RefreshConversationList();
        }
    }

    private string? PromptForConversationTitle(string currentTitle)
    {
        var dialog = new Window
        {
            Title = "Rename Chat",
            Owner = this,
            Width = 360,
            Height = 150,
            WindowStartupLocation = WindowStartupLocation.CenterOwner,
            ResizeMode = ResizeMode.NoResize,
            WindowStyle = WindowStyle.ToolWindow,
            Background = new SolidColorBrush(Color.FromRgb(23, 18, 32))
        };
        var panel = new StackPanel { Margin = new Thickness(16) };
        var input = new TextBox
        {
            Text = currentTitle,
            MaxLength = 120,
            Margin = new Thickness(0, 0, 0, 12)
        };
        var save = new Button
        {
            Content = "Save",
            Style = (Style)FindResource("PillButton"),
            HorizontalAlignment = HorizontalAlignment.Right,
            IsDefault = true
        };
        save.Click += (_, _) => dialog.DialogResult = true;
        panel.Children.Add(input);
        panel.Children.Add(save);
        dialog.Content = panel;
        dialog.Loaded += (_, _) =>
        {
            input.Focus();
            input.SelectAll();
        };
        return dialog.ShowDialog() == true ? input.Text : null;
    }

    // ------------------------------------------------------------
    // Manual screenshot capture
    // ------------------------------------------------------------

    private async void CaptureScreenButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        if (_isCapturingScreen || _isClosed)
            return;

        _isCapturingScreen = true;
        CaptureScreenButton.IsEnabled = false;

        FooterStatus.Text = "Capturing primary screen";

        try
        {
            // The service returns JPEG image data encoded as Base64.
            var screenshot = await Task.Run(
                () => ScreenCaptureService.CapturePrimaryScreenAsBase64(
                    maxWidth: 1280,
                    quality: 70L));

            if (_isClosed)
                return;

            _pendingScreenshotBase64 = screenshot;

            FooterStatus.Text =
                "Screenshot ready - type a question and send it";
        }
        catch (Exception ex)
        {
            FooterStatus.Text =
                "Screen capture failed: " + ex.Message;

            MessageBox.Show(
                "Lumi couldn't capture the primary screen.\n\n" +
                ex.Message,
                "Screen Capture",
                MessageBoxButton.OK,
                MessageBoxImage.Warning);
        }
        finally
        {
            _isCapturingScreen = false;

            if (!_isClosed)
                CaptureScreenButton.IsEnabled = true;
        }
    }

    // ------------------------------------------------------------
    // Vision Mode toggle
    // ------------------------------------------------------------

    private async void VisionModeButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        if (_isClosed || _isVisionStarting)
            return;

        if (_visionModeEnabled())
        {
            await StopVisionModeAsync();
            return;
        }

        await StartVisionModeAsync();
    }

    private bool _visionModeEnabled()
    {
        return _visionCancellation is not null &&
               !_visionCancellation.IsCancellationRequested;
    }

    private async Task StartVisionModeAsync()
    {
        if (_isVisionStarting || _isClosed)
            return;

        if (_historyLoadFailed ||
            (_activeConversationId is not null && !_historyLoaded))
        {
            MessageBox.Show(
                "Conversation history isn't available yet. Wait for the " +
                "history load to finish before starting Vision Mode.",
                "Vision Mode");

            return;
        }

        _isVisionStarting = true;
        UpdateVisionButton();

        try
        {
            FooterStatus.Text =
                "Starting Vision Mode - preparing screen capture";

            // Take a baseline image so the initial screen isn't immediately
            // reported as a new observation.
            var initialFrame = await Task.Run(
                () => ScreenCaptureService.CapturePrimaryScreenAsBase64(
                    maxWidth: 640,
                    quality: 55L));

            if (_isClosed)
                return;

            _lastVisionFrameHash = ComputeImageHash(initialFrame);
            _lastVisionRemark = null;
            _lastVisionRemarkUtc = DateTime.MinValue;

            _visionCancellation?.Dispose();
            _visionCancellation = new CancellationTokenSource();

            var token = _visionCancellation.Token;

            _visionTask = RunVisionLoopAsync(token);

            UpdateVisionButton();

            FooterStatus.Text =
                "Vision Mode ON - local screen observations enabled";
        }
        catch (Exception ex)
        {
            _visionCancellation?.Cancel();
            _visionCancellation?.Dispose();
            _visionCancellation = null;
            _visionTask = null;

            UpdateVisionButton();

            FooterStatus.Text =
                "Couldn't start Vision Mode: " + ex.Message;
        }
        finally
        {
            _isVisionStarting = false;
            UpdateVisionButton();
        }
    }

    private async Task StopVisionModeAsync()
    {
        var cancellation = _visionCancellation;
        var runningTask = _visionTask;

        _visionCancellation = null;
        _visionTask = null;

        try
        {
            cancellation?.Cancel();

            if (runningTask is not null)
            {
                try
                {
                    await runningTask;
                }
                catch (OperationCanceledException)
                {
                    // Expected when Vision Mode is turned off.
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine(
                        $"Vision Mode shutdown: {ex.Message}");
                }
            }
        }
        finally
        {
            cancellation?.Dispose();

            _lastVisionFrameHash = null;
            _lastVisionRemark = null;
            _lastVisionRemarkUtc = DateTime.MinValue;

            UpdateVisionButton();

            if (!_isClosed)
            {
                FooterStatus.Text = "Vision Mode OFF";
            }
        }
    }

    private void UpdateVisionButton()
    {
        if (_isClosed)
            return;

        if (VisionModeButton is null)
            return;

        VisionModeButton.Content =
            _visionModeEnabled()
                ? "?   Vision Mode: ON"
                : "?   Vision Mode: OFF";

        VisionModeButton.IsEnabled = !_isVisionStarting;
    }

    // ------------------------------------------------------------
    // Vision Mode observation loop
    // ------------------------------------------------------------

    private async Task RunVisionLoopAsync(
        CancellationToken cancellationToken)
    {
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                var delay = GetRandomVisionDelay();

                await Task.Delay(delay, cancellationToken);

                if (cancellationToken.IsCancellationRequested)
                    break;

                // Don't inspect the screen while a message is being sent.
                // This also avoids competing writes to saved history.
                if (_isSending || _isCapturingScreen || _isClosed)
                    continue;

                string screenshot;

                try
                {
                    screenshot = await Task.Run(
                        () => ScreenCaptureService
                            .CapturePrimaryScreenAsBase64(
                                maxWidth: 640,
                                quality: 55L),
                        cancellationToken);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine(
                        $"Vision capture failed: {ex.Message}");

                    continue;
                }

                cancellationToken.ThrowIfCancellationRequested();

                var frameHash = ComputeImageHash(screenshot);

                // Don't send unchanged frames to the vision model.
                if (string.Equals(
                    frameHash,
                    _lastVisionFrameHash,
                    StringComparison.Ordinal))
                {
                    continue;
                }

                _lastVisionFrameHash = frameHash;

                // A normal chat might have started while the screenshot
                // was being captured.
                if (_isSending || _isClosed)
                    continue;
                var requestConversationId = _activeConversationId;
                if (requestConversationId is null ||
                    !_conversationsById.TryGetValue(
                        requestConversationId,
                        out var requestConversation))
                    continue;
                var requestGeneration =
                    Interlocked.Read(ref _conversationGeneration);
                var requestSessionId =
                    GetOrCreateAgentSessionId(requestConversationId);

                string? remark;

                try
                {
                    remark = await GetVisionRemarkAsync(
                        requestConversationId,
                        requestConversation,
                        requestSessionId,
                        screenshot,
                        cancellationToken);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine(
                        $"Vision request failed: {ex.Message}");

                    continue;
                }

                cancellationToken.ThrowIfCancellationRequested();
                if (!IsCurrentConversation(
                        requestConversationId,
                        requestGeneration))
                    continue;

                if (string.IsNullOrWhiteSpace(remark) ||
                    IsNoComment(remark))
                {
                    continue;
                }

                remark = remark.Trim();

                if (remark.Length == 0)
                    continue;

                if (string.Equals(
                    remark,
                    _lastVisionRemark,
                    StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (DateTime.UtcNow - _lastVisionRemarkUtc <
                    VisionRemarkCooldown)
                {
                    continue;
                }

                // All UI updates and persistence happen on the WPF UI thread.
                var updateOperation = Dispatcher.InvokeAsync(async () =>
                {
                    if (cancellationToken.IsCancellationRequested ||
                        _isClosed ||
                        !_visionModeEnabled() ||
                        _isSending ||
                        !IsCurrentConversation(
                            requestConversationId,
                            requestGeneration))
                    {
                        return;
                    }

                    _lastVisionRemark = remark;
                    _lastVisionRemarkUtc = DateTime.UtcNow;

                    var mood = DefaultMood;
                    try
                    {
                        mood = await _agentApi.ClassifyEmotionAsync(
                            "wpf",
                            requestSessionId,
                            remark,
                            cancellationToken);
                    }
                    catch (OperationCanceledException)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        System.Diagnostics.Debug.WriteLine(
                            $"Lumi vision emotion classification failed: {ex}");
                    }
                    if (!SupportedMoods.Contains(mood))
                        mood = DefaultMood;
                    if (!IsCurrentConversation(
                            requestConversationId,
                            requestGeneration))
                        return;

                    var updatedMessages = _messages
                        .Append(new ChatMessage("assistant", remark))
                        .ToList();
                    _messages.Clear();
                    _messages.AddRange(updatedMessages);
                    AddMessageBubble(
                        "Lumi",
                        remark,
                        isUser: false);
                    SetAvatarMood(mood);
                    UpdateActiveConversationUi();

                    try
                    {
                        await SaveConversationAsync(
                            requestConversationId,
                            updatedMessages,
                            mood);
                        if (!IsCurrentConversation(
                                requestConversationId,
                                requestGeneration))
                            return;

                        FooterStatus.Text =
                            "Vision Mode ON - observation added";
                    }
                    catch (Exception ex)
                    {
                        if (IsCurrentConversation(
                                requestConversationId,
                                requestGeneration))
                        {
                            FooterStatus.Text =
                                "Vision remark shown, but history save failed: " +
                                ex.Message;
                        }
                    }

                    // Show the observation in the floating pet's speech bubble.
                    DesktopPetWindow.Instance?.SpeakSequence(
                        remark,
                        5000,
                        mood);

                    // Play the observation aloud only when OmniVoice is enabled.
                    if (_voiceEnabled && !_isClosed)
                    {
                        var voiceId = Interlocked.Increment(
                            ref _voiceRequestId);

                        _ = SpeakReplyAsync(remark, voiceId);
                    }
                });
                await updateOperation.Task.Unwrap();
            }
        }
        catch (OperationCanceledException)
        {
            // Expected when Vision Mode is disabled.
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"Vision loop failed: {ex}");
        }
    }

    private async Task<string?> GetVisionRemarkAsync(
        string conversationId,
        ConversationInfo conversation,
        string sessionId,
        string screenshotBase64,
        CancellationToken cancellationToken)
    {
        return await _agentApi.ChatAsync(
            "wpf",
            "ambient",
            conversationId,
            sessionId,
            Array.Empty<AgentChatTurn>(),
            "Look at the current desktop and decide whether there is one " +
            "brief, useful, non-sensitive observation worth sharing.",
            screenshotBase64,
            cancellationToken,
            new AgentConversationContext(
                conversation.Mood,
                conversation.Summary,
                conversation.Instructions));
    }

    private static TimeSpan GetRandomVisionDelay()
    {
        var minimumMilliseconds =
            (int)VisionMinimumDelay.TotalMilliseconds;

        var maximumMilliseconds =
            (int)VisionMaximumDelay.TotalMilliseconds;

        return TimeSpan.FromMilliseconds(
            Random.Shared.Next(
                minimumMilliseconds,
                maximumMilliseconds + 1));
    }

    private static string ComputeImageHash(string base64)
    {
        var bytes = Convert.FromBase64String(base64);
        var hash = SHA256.HashData(bytes);

        return Convert.ToHexString(hash);
    }

    private static bool IsNoComment(string text)
    {
        return string.Equals(
            text.Trim().Trim('"', '\'', '.', ' ', '\r', '\n'),
            "NO_COMMENT",
            StringComparison.OrdinalIgnoreCase);
    }

    // ------------------------------------------------------------
    // Chat input and model requests
    // ------------------------------------------------------------

    private async void SendButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        await SendMessageAsync();
    }

    private async void MessageInput_KeyDown(
        object sender,
        System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key == Key.Enter &&
            Keyboard.Modifiers != ModifierKeys.Shift)
        {
            e.Handled = true;
            await SendMessageAsync();
        }
    }

    private async Task SendMessageAsync()
    {
        var text = MessageInput.Text.Trim();

        if (_isSending || text.Length == 0 || _isClosed)
            return;

        var requestConversationId = _activeConversationId;
        var requestConversation = _activeConversation;
        if (requestConversationId is null || requestConversation is null ||
            !_historyLoaded || _historyLoadFailed)
        {
            MessageBox.Show(
                "Saved conversations aren't loaded, so Lumi won't send this message.",
                "History Unavailable");

            return;
        }
        var requestGeneration = Interlocked.Read(ref _conversationGeneration);
        var requestMood = _activeMood;
        var sessionId = GetOrCreateAgentSessionId(requestConversationId);

        // Consume the screenshot once. It is not stored in ChatMessage
        // or in the saved conversation JSON.
        var screenshot = _pendingScreenshotBase64;
        _pendingScreenshotBase64 = null;

        _isSending = true;
        RefreshConversationList();
        MessageInput.Clear();
        _chatCancellation?.Dispose();
        var cancellation = new CancellationTokenSource();
        _chatCancellation = cancellation;

        FooterStatus.Text = screenshot is null
            ? "Lumi is thinking"
            : "Lumi is analyzing your screenshot";

        _messages.Add(new ChatMessage("user", text));
        var requestMessages = _messages.ToList();

        AddMessageBubble(
            "You",
            screenshot is null
                ? text
                : text + "\n\n[Screen capture attached]",
            isUser: true);

        Border? replyBlock = null;
        var replyText = new StringBuilder();

        try
        {
            await SaveConversationAsync(
                requestConversationId,
                requestMessages,
                requestMood);
            if (!IsCurrentConversation(requestConversationId, requestGeneration))
                return;
            cancellation.Token.ThrowIfCancellationRequested();

            replyBlock = AddMessageBubble(
                "Lumi",
                "Thinking...",
                isUser: false);

            var recentMessages = _messages
                .Where(m => m.Role != "system")
                .TakeLast(RecentMessagesForAgent)
                .ToList();

            var history = recentMessages
                .Take(Math.Max(0, recentMessages.Count - 1))
                .Select(message => new AgentChatTurn(
                    message.Role,
                    message.Content));
            await _agentApi.StreamChatAsync(
                "wpf",
                screenshot is null ? "chat" : "vision",
                requestConversationId,
                sessionId,
                history,
                text,
                screenshot,
                delta =>
                {
                    replyText.Append(delta);
                    if (replyBlock is not null &&
                        IsCurrentConversation(requestConversationId, requestGeneration))
                        UpdateBubbleText(replyBlock, replyText.ToString());
                },
                cancellation.Token,
                new AgentConversationContext(
                    requestMood,
                    requestConversation.Summary,
                    requestConversation.Instructions),
                requestConversation.ManualSkillId);

            if (!IsCurrentConversation(requestConversationId, requestGeneration))
                return;
            cancellation.Token.ThrowIfCancellationRequested();

            var finalReply = replyText.ToString().Trim();

            if (finalReply.Length == 0)
            {
                finalReply =
                    "Hmm... I didn't get a reply that time. Try again?";
            }

            var replyMood = DefaultMood;
            try
            {
                replyMood = await _agentApi.ClassifyEmotionAsync(
                    "wpf",
                    sessionId,
                    finalReply,
                    cancellation.Token);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine(
                    $"Lumi emotion classification failed: {ex}");
            }
            if (!SupportedMoods.Contains(replyMood))
                replyMood = DefaultMood;
            if (!IsCurrentConversation(requestConversationId, requestGeneration))
                return;

            var completedMessages = requestMessages
                .Append(new ChatMessage("assistant", finalReply))
                .ToList();
            _messages.Add(
                new ChatMessage("assistant", finalReply));
            SetAvatarMood(replyMood);
            UpdateActiveConversationUi();

            if (replyBlock is not null)
            {
                UpdateBubbleText(replyBlock, finalReply);
            }

            DesktopPetWindow.Instance?.SpeakSequence(
                finalReply,
                5000,
                replyMood);
            if (_voiceEnabled)
            {
                var voiceId = Interlocked.Increment(
                    ref _voiceRequestId);
                _ = SpeakReplyAsync(finalReply, voiceId);
            }

            await SaveConversationAsync(
                requestConversationId,
                completedMessages,
                replyMood);
            if (!IsCurrentConversation(requestConversationId, requestGeneration))
                return;

            FooterStatus.Text =
                $"History saved - {_savedMemories.Count} memories loaded";
        }
        catch (OperationCanceledException) when (
            cancellation.IsCancellationRequested)
        {
            // Expected when switching conversations or closing the window.
        }
        catch (Exception ex)
        {
            if (!IsCurrentConversation(requestConversationId, requestGeneration))
            {
                System.Diagnostics.Debug.WriteLine(
                    $"Late Lumi response ignored for {requestConversationId}: {ex.Message}");
                return;
            }
            if (replyBlock is not null)
            {
                var partial = replyText.ToString();

                UpdateBubbleText(
                    replyBlock,
                    partial.Length > 0
                        ? partial + "\n\n(Response or save failed.)"
                        : "I couldn't complete that request.");
            }

            FooterStatus.Text =
                "Request/history save failed: " + ex.Message;

            ConnectionStatus.Text = "Request or storage error";
            ConnectionStatus.Foreground = Brushes.Khaki;
        }
        finally
        {
            if (ReferenceEquals(_chatCancellation, cancellation))
            {
                _chatCancellation = null;
                cancellation.Dispose();
            }
            _isSending = false;

            if (!_isClosed)
            {
                SendButton.IsEnabled =
                    _historyLoaded && !_historyLoadFailed &&
                    !_conversationActionBusy;
                if (IsCurrentConversation(
                        requestConversationId,
                        requestGeneration))
                {
                    MessageInput.Focus();
                    MessagesScroll.ScrollToEnd();
                }
                RefreshConversationList();
            }
        }
    }

    // ------------------------------------------------------------
    // Chat display
    // ------------------------------------------------------------

    private Border AddMessageBubble(
        string name,
        string text,
        bool isUser)
    {
        var stack = new StackPanel();

        stack.Children.Add(new TextBlock
        {
            Text = name + "  �  " + DateTime.Now.ToString("HH:mm"),
            Foreground = new SolidColorBrush(
                (Color)ColorConverter.ConvertFromString(
                    isUser ? "#E7AFD9" : "#D7B9F0")),
            FontSize = 10,
            FontWeight = FontWeights.SemiBold,
            Margin = new Thickness(0, 0, 0, 7)
        });

        var body = new TextBlock
        {
            Text = text,
            Foreground = Brushes.WhiteSmoke,
            FontSize = 13,
            TextWrapping = TextWrapping.Wrap,
            LineHeight = 20
        };

        stack.Children.Add(body);

        var border = new Border
        {
            Background = new SolidColorBrush(
                (Color)ColorConverter.ConvertFromString(
                    isUser ? "#302039" : "#211A2C")),
            BorderBrush = new SolidColorBrush(
                (Color)ColorConverter.ConvertFromString(
                    isUser ? "#6A466E" : "#493958")),
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(
                13, 13, isUser ? 3 : 13, isUser ? 13 : 3),
            Padding = new Thickness(14),
            Margin = new Thickness(
                isUser ? 45 : 0,
                0,
                isUser ? 0 : 45,
                14),
            HorizontalAlignment = isUser
                ? HorizontalAlignment.Right
                : HorizontalAlignment.Left,
            MaxWidth = 590,
            Child = stack
        };

        MessagesPanel.Children.Add(border);
        MessagesScroll.ScrollToEnd();

        return border;
    }

    private static void UpdateBubbleText(
        Border border,
        string text)
    {
        if (border.Child is StackPanel stack &&
            stack.Children.Count > 1 &&
            stack.Children[1] is TextBlock body)
        {
            body.Text = text;
        }
    }

    // ------------------------------------------------------------
    // New chat
    // ------------------------------------------------------------

    private async void NewChatButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        await StartNewConversationAsync();
    }

    private async void ClearChatButton_Click(
        object sender,
        RoutedEventArgs e)
    {
        await ClearConversationAsync();
    }

    // ------------------------------------------------------------
    // Desktop pet window
    // ------------------------------------------------------------

    private void DesktopPetButton_Click(object sender, RoutedEventArgs e)
    {
        if (_desktopPetWindow is null)
        {
            _desktopPetWindow = new DesktopPetWindow();
            _desktopPetWindow.Closed += (_, _) => _desktopPetWindow = null;
            _desktopPetWindow.Show();
            _desktopPetWindow.SetEmotion(_activeMood);
        }
        else if (!_desktopPetWindow.IsVisible)
        {
            _desktopPetWindow.Show();
            _desktopPetWindow.Activate();
            _desktopPetWindow.SetEmotion(_activeMood);
        }
        else
        {
            _desktopPetWindow.Activate();
            _desktopPetWindow.SetEmotion(_activeMood);
        }
    }

    // ------------------------------------------------------------
    // Window controls
    // ------------------------------------------------------------

    private void TitleBar_MouseLeftButtonDown(
        object sender,
        MouseButtonEventArgs e)
    {
        if (e.ButtonState == MouseButtonState.Pressed)
        {
            try
            {
                DragMove();
            }
            catch (InvalidOperationException)
            {
                // Window is no longer movable.
            }
        }
    }

    private void MinimizeButton_Click(
        object sender,
        RoutedEventArgs e) =>
        WindowState = WindowState.Minimized;

    private void CloseButton_Click(
        object sender,
        RoutedEventArgs e) =>
        Close();

    protected override void OnClosed(EventArgs e)
    {
        _isClosed = true;

        try
        {
            _chatCancellation?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // The chat request has already completed.
        }

        Interlocked.Increment(ref _voiceRequestId);
        _voice.Dispose();

        var cancellation = _visionCancellation;

        _visionCancellation = null;
        _visionTask = null;

        try
        {
            cancellation?.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // The cancellation source has already been disposed.
        }

        // The running loop observes cancellation and exits. Don't block
        // the UI thread while the window is closing.
        cancellation?.Dispose();

        _pendingScreenshotBase64 = null;

        base.OnClosed(e);
    }

    private sealed class ConversationInfo
    {
        public required string Id { get; init; }
        public required string Title { get; set; }
        public required List<ChatMessage> Messages { get; set; }
        public required string Mood { get; set; }
        public required int Revision { get; set; }
        public required string CreatedAt { get; set; }
        public required string UpdatedAt { get; set; }
        public string? Summary { get; set; }
        public string? Instructions { get; set; }
        public string? ManualSkillId { get; set; }
    }

    private sealed record ChatMessage(
        string Role,
        string Content);
}
