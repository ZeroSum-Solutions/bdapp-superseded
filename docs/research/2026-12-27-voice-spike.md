# Voice for the owner app: what was measured (ZSB-75, part 1)

Date: 2026-12-27. Status: open. **No real phone was used, so this does not close ZSB-75.** It is enough to choose
what the first version is built on (`docs/requirements/companion.md` CP-18 to CP-22), not to say that voice works or is fast enough.

## Tried

Ten sentences the companion must understand, read by a voice of macOS (Samantha), as sound files fed at the speed of speech.
All names are invented.

| Where | Recogniser | Result |
|---|---|---|
| iPhone 18 Pro simulator, iOS 27.2, native build | `expo-speech-recognition` 58.2.0 (`SFSpeechRecognizer`) | The build works. Recognition fails on every file with "Failed to initialize recognizer", with and without the network, although the phone reports it as available. The simulator has no speech model. |
| The same simulator | `expo-speech` (system voice) | The first sound starts 25 to 93 ms after the call. |
| MacBook, M4 Max, macOS 27.2 | `SFSpeechRecognizer`, on the device | Refused: "Siri and Dictation are disabled". It asked for no speech permission. |
| MacBook, M4 Max, macOS 27.2 | `SpeechAnalyzer` with `SpeechTranscriber` (iOS 26 and later) | Works with Dictation off. Text is final 50 to 93 ms after the sound is stopped. Eight sentences of ten are right to the letter; the other two have a name wrong. |

What the last one heard:

- "Show Jonah Petrakis." became "Show Jonah Petrachus.", and with its faster setting "Shaljonah Petrachus."
- "Reply to Maren Ashby saying …" became "Reply to Marin Ashby saying …". "Priya Calloway" was right.
- "ten" is written "10".

These figures are from a Mac and from another interface than the app uses. They say nothing about a phone.

## What follows from it

- **Dictation can be off.** Then the older interface refuses. The app has to say so and go on with typing.
- **iOS shows a misleading sentence** when an app asks for speech recognition: that sound is sent to Apple. By its documentation the module
  needs only the microphone when recognition stays on the phone, so the app does not ask for the other permission. To be checked on a real iPhone.
- **Names are the weak spot.** The companion finds nobody or asks; it never takes the nearest name.
- **The pause costs the most.** With a pause of 700 ms to notice the end of speech, the goal of 800 ms has no room left for the server and the voice.

## Choice for the first version

`expo-speech-recognition` (MIT) and `expo-speech` (MIT), on the phone only. One module covers iOS and Android, no sound leaves the phone
and nothing is paid per minute. `SpeechAnalyzer` is the first candidate if a real iPhone shows the older interface to be slow or wrong: it is
newer and does not need Dictation, but it is iOS 26 or later only and needs native code of our own. No paid speech service was tried.

## Still to do on a real iPhone and a real Android phone

- The ten sentences by a person, in a quiet room and in a shop. Words wrong, and names wrong with and without hints.
- Time from the end of speech to the first spoken word: with Done and after a pause. Median and worst of 30.
- First tap: which permissions are asked. Refusal, then the way through the settings.
- Dictation off (iPhone). English not downloaded (Android).
- A call, an alarm and Siri while it listens; headphones in and out; the silent switch; loudness of the spoken answer right after listening.
- VoiceOver and TalkBack: the answer is heard once.
- A dictated reply with pauses: is 1,600 ms long enough?
- The original or licensed voice of D-8, which this version does not have.
