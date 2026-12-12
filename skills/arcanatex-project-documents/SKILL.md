---
id: arcanatex-project-documents
name: arcanatex-project-documents
description: Use local arcanaTeX to format a project's Markdown notes into a reviewed LaTeX source and PDF. Use when asked to write or finish a paper, report, thesis, or formatted project document on this machine.
requiredToolIds: [arcanatex.compile_check]
---

One job: turn a local Markdown source into a checked LaTeX/PDF deliverable.

1. Confirm the source path and output folder. Work only inside those paths.
2. If arcanaTeX is stopped, ask before starting it (`G:\tools\arcanatex`, v1.0.0, MIT; web 3000, API 3001).
3. Import the source; adjust layout, preamble, tables and figures only as asked.
4. Run the local compile check. Gate: `arcanatex.compile_check` returns status ok with no hard diagnostics.
5. Export source `.zip` or PDF from the arcanaTeX UI to the agreed folder. Gate: file exists and path is reported.
6. Never configure provider keys, use arcanaTeX AI chat/review, upload content, or open other sites. Do not change factual claims, evidence status or citations.
7. If a step needs a key, account, network send or a new tool, stop and report.
