# Similar software

## Local Scribe from UIC

[TRAILblazer-Lab-UIC/localscribe on GitHub](https://github.com/TRAILblazer-Lab-UIC/localscribe) is a separate desktop project for research interviews. This comparison uses [revision f8781f9](https://github.com/TRAILblazer-Lab-UIC/localscribe/tree/f8781f9856a1e430c652a7b1ac76991efaea468e) and its documentation. I reviewed the source and guides without installing the desktop app.

Our browser app already handles transcription, automatic speaker detection, local media editing and exports. UIC's strongest contribution is how it helps a person **finish checking a transcript**. A reviewer can return to disputed passages, record decisions and hand work to another reviewer.

| Workflow | UIC implementation | Our starting point | What to try |
| --- | --- | --- | --- |
| Review | [Review queue](https://github.com/TRAILblazer-Lab-UIC/localscribe/blob/main/docs/guides/review-mode.md) and [state transitions](https://github.com/TRAILblazer-Lab-UIC/localscribe/blob/main/app/review.py) | [Timed segments and playback](../../src/main.ts) | Add a flag to a segment and a keyboard action to replay the next flag with two seconds of context. Reopen a reviewed segment after a text or speaker edit. |
| Speakers | [Roster and number keys](https://github.com/TRAILblazer-Lab-UIC/localscribe/blob/main/docs/guides/speakers.md) | [Automatic diarization](../../src/asr/diarization.ts) and global speaker rename | Let a reviewer reassign just one turn. Reserve number keys for focused rows, so typing in the transcript stays safe. |
| Privacy | [Decide on each potential identifier](https://github.com/TRAILblazer-Lab-UIC/localscribe/blob/main/docs/guides/de-identification.md) | [Document Studio](../../src/documents/document-studio.ts) flags likely sensitive lines in OCR output | Offer replace, skip and undo on a transcript copy. Test every export for leaks through speaker names, word arrays and metadata. Warn that the source audio is unchanged. |
| Terminology | [Vocabulary profiles](https://github.com/TRAILblazer-Lab-UIC/localscribe/blob/main/docs/guides/vocabulary-profiles.md) | Language and model settings | Allow a local glossary of names and acronyms. Preview whole-word corrections before applying them. Only pass hints to models that support them. |
| Collaboration | [Offline handoff](https://github.com/TRAILblazer-Lab-UIC/localscribe/blob/main/docs/guides/comments-and-offline-handoff.md) | [JSON and timed exports](../../src/app/exports.ts) | Start with a versioned review file containing stable segment IDs and comments. Omit media by default and reject mismatched revisions before merging. |

### Browser implementation

Open **Review & edit** on a transcript. Filter by flag or review status, replay timed passages with two seconds of context, and change individual speakers. With a passage focused, keys 1 to 9 assign speakers. Editing a reviewed passage reopens it. Suggestions use text patterns only. Apply saves decisions with the transcript when history is enabled.

**Find & replace** works on the draft. **Privacy** suggests emails and long numbers. Select other text manually. Download private TXT to substitute generic speaker labels, then cancel to keep the original transcript. Inspect the copy for missed identifiers. Source recordings and existing exports remain unchanged.

### Further testing

Test with the [UIC synthetic interview demo](https://github.com/TRAILblazer-Lab-UIC/localscribe/tree/main/demo). Flag two turns, reassign one speaker, reload, replay the next flag and export SRT and JSON. Check that the other turns keep their names and timing. Measure time to correct both turns and count missed flags against the current editor.

## Other projects on GitHub

| Project | Useful comparison | Experiment for our app |
| --- | --- | --- |
| [Buzz](https://github.com/chidiwilliams/buzz) | Offline transcription and translation on desktop | Compare how quickly a first-time user can choose a suitable local model and finish a batch. |
| [WhisperX](https://github.com/m-bain/whisperX) | Word alignment and speaker attribution | Use it as a reference for word boundaries, overlapping voices and edits after transcription. Check alignment separately from text accuracy. |
| [Subtitle Edit](https://github.com/SubtitleEdit/subtitleedit) | Subtitle editing and timing | Test a pre-export report for overlapping cues, long lines and excessive reading speed. Link each issue to playback. |

These are product comparisons. No upstream application code or assets were imported.
