# Local chat API

The chat on this device is a channel of the engine, like Telegram
(`packages/channel-local`). Desktop and phone apps can use it as their chat
backend. [Turn it on](INSTALL.md#chat-on-this-device-without-telegram) first.

| | |
| --- | --- |
| Address | `http://127.0.0.1:<SKOOBI_LOCAL_CHAT_PORT>`, 3120 by default |
| Key | `Authorization: Bearer <SKOOBI_LOCAL_CHAT_TOKEN>` on every request |
| Chat id in the engine | `tg:local:1`, folder `groups/local_owner` |

The chat id uses the engine's `tg:<bot>:<chat>` form with the reserved bot id
`local`, so memory, history, tasks and owner checks follow the same rules as
for a named Telegram bot. Nothing is sent to Telegram.

Whoever holds the key is the owner. Requests from web pages are refused: any
request with an `Origin` header, or with a `Host` other than `127.0.0.1` or
`localhost`, gets `403`.

## Requests

`GET /v1/status` returns `{ api, assistant, activity }`.

`POST /v1/messages` with `{ "id": "<uuid>", "text": "..." }` sends a message
of up to 32,000 characters and returns `202 { id, seq, duplicate }`. Create
the id once per message and repeat the request with the same id if the answer
was lost: the message runs only once. The same id with another text gets `409`.

`GET /v1/messages?limit=50&before=<seq>` returns history, oldest first. Without
`before` it returns the newest page. `limit` is at most 200.

`GET /v1/messages?after=<seq>&wait=25&activity=<version>` returns what is newer
than `seq`. With `wait` (seconds, at most 25) it holds the request until a new
message or a change of activity. Send back the last `activity.version` you saw,
so that a change between two requests is not missed.

`GET /v1/files/<message id>` returns the file attached to a message.

A message is
`{ seq, id, role: "owner" | "assistant", text, created_at, file?: { name, size } }`.
`activity` is `{ version, working, progress }`, where `progress` is a short
status text or `null`. Errors are `{ "error": "<code>" }`.

## Not available yet

- Photos, files and voice messages from the owner.
- Importing the history of another app.
- Clearing the chat, and more than one person or profile.
- Reading and deleting memory records over this API. The agent can do both
  when asked in the chat.
