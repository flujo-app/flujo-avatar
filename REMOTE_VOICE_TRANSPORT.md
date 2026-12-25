# Host-owned voice transport

The source adapter accepts an optional `NativeVoiceTransport` through `useNativeRouterVoice`. The local default preserves `/api/avatar/*`, `/avatar-audio-capture.js`, JSON bodies, locale and the non-authorizing `x-flujo-avatar-client` correlation header.

An authenticated host supplies an immutable `scopeKey`, `workletUrl` and `request(endpoint, init)` callback. The callback must capture its authenticated principal/session/workspace/revocation scope, preserve the abort signal, and add its own same-origin credentials and CSRF policy. A scope key is correlation, never an authorization credential. No host bearer is part of this interface.

Each connection captures the callback, scope and worklet once. A scope replacement disconnects capture, pending recognition, streamed playback and receipts; late old-scope responses are cancelled and cannot deliver work. HTTP 401 or 403 closes the voice session. Same-scope history resets serialize; another scope remains independent. Every reset sends exactly `{}` and a failed reset does not poison reconnection. Hosts remain responsible for real server authorization, scope changes and in-flight revocation.

Speech, answers and conversations have no length limit. What a host has to do for that:

- `native-input` only recognizes one recording of at most 30 seconds and answers `{ text }`. Long speech arrives as several such requests, sometimes at the same time, so it must not begin or end a turn.
- `native-turn` accepts `said` beside `audio`: the recognized words the person spoke just before that recording. Pass the validated value to `begin` and `streamNativeTurn`; both belong to one message.
- Let the answer stream as long as it sends sound. `streamNativeTurn` goes on by itself when the AI reaches its limit or loses its connection, and ends when no sound arrives for `NATIVE_AUDIO.standstillMs`. Call `ledger.deliver(turn, event)` for every event, so an interrupted answer is remembered as far as it was heard.
- `streamNativeTurn` emits nothing before the first sound. A failure until then is thrown: answer it as an error status, and the browser, which still holds what was said, asks again. `begin` remembers a repeated question once.
- Requests are repeated after network failures and the statuses 408, 429 and 5xx. Other statuses end the request, so answer your own time limit with 504 and keep 499 for a request somebody cancelled. `speech_refused` (422) drops only the one recording it answers.
- A host that speaks a saved reply with Pocket answers the request for `piece` n and sets `x-speech-pieces` to the number of pieces.

This is portable source synchronized into Flujo. Run `npm run build`, `npm run pack:sdk` and `npm run sync:flujo -- <Flujo-checkout>`; the source copy, the packed SDK and the generated provenance always come from one release. Copy `tests/integration/useNativeRouterVoice.test.tsx` to `__tests__/frontend/hooks/useNativeRouterVoice.test.tsx` in the consumer to run the mounted qualification with its own lockfile.

Qualification: 44 package/adapter tests, including five transport tests with a real loopback HTTP fixture; 8 mounted React hook tests in a Flujo checkout with independently installed dependencies. The first mounted run caught a capture session remaining connected after a recognition 401; the final run passes after teardown was added. Fixtures use no microphone hardware, upstream model or production credential. Cloud hosting, voice provider availability and human microphone acceptance are separate evidence.
