# Local chat API

The chat on this device is a channel of the engine, like Telegram
(`packages/channel-local`). Desktop and phone apps can use it as their chat
backend. [Turn it on](INSTALL.md#chat-on-this-device-without-telegram) first.

| | |
| --- | --- |
| Address | `http://127.0.0.1:<SKOOBI_LOCAL_CHAT_PORT>`, 3120 by default |
| or a Unix socket | `SKOOBI_LOCAL_CHAT_SOCKET=<absolute path>`, used instead of the port |
| Key | `Authorization: Bearer <SKOOBI_LOCAL_CHAT_TOKEN>` on every request |
| Chat id in the engine | `tg:local:1`, folder `groups/local_owner` |

The chat id uses the engine's `tg:<bot>:<chat>` form with the reserved bot id
`local`, so memory, history, tasks and owner checks follow the same rules as
for a named Telegram bot. Nothing is sent to Telegram.

Whoever holds the key is the owner. Requests from web pages are refused: any
request with an `Origin` header, or with a `Host` other than `127.0.0.1` or
`localhost`, gets `403`.

Use the socket where other apps share the loopback interface, as on Android:
any app could take the port first and read the key. The engine creates the
socket for its own user only (mode `0600`). Requests are the same HTTP. The
path may be at most 103 bytes long. A socket left behind by a crash is
replaced; a file or a socket in use is not.

## Questions and answers

Every message from the owner is a turn of its own. The engine gets them one at
a time and in order, so an answer always belongs to one question. A question
has a `state`:

| `state` | `error` | Meaning |
| --- | --- | --- |
| `queued` | none | Waits for its turn |
| `queued` | set | On hold: the engine tries again by itself, and at once when the owner writes again |
| `running` | none | The agent works on it |
| `done` | none | Answered |
| `failed` | set | Will not be answered |

`error` is `auth` (Codex is not signed in), `limit`, `network`, `timeout`,
`overloaded`, `unavailable`, `internal` or, for a failed question, `stopped`.
The chat also gets an explanation as an ordinary message, except for `stopped`.
Treat an unknown code as `internal`.

Messages that arrive while a question is running have its id in `reply_to`:
answers, files, and the explanation of a failure. A reminder that arrives
between questions has none.

Commands and tools of the agent see the id of the question they work for in
`SKOOBI_LOCAL_TURN_ID`. Scheduled tasks do not have it. After a restart the
engine runs an unfinished question again under the same id.

## Requests

`GET /v1/status` returns `{ api, assistant, activity }`.

`POST /v1/messages` with `{ "id": "<uuid>", "text": "..." }` sends a message
of up to 32,000 characters and returns `202 { id, seq, duplicate }`. Create
the id once per message and repeat the request with the same id if the answer
was lost: the message runs only once. The same id with another text gets `409`.

`POST /v1/messages/<id>/stop` stops one question together with the processes
of its agent and returns `202 { id, state, error? }`. A running question is
still `running` in that answer and becomes `failed` with `stopped` within
moments. A finished question stays as it is, an unknown id gets `404`. The
questions behind it go on. A typed «стоп» stops the running question and drops
the ones behind it.

`GET /v1/messages?limit=50&before=<seq>` returns history, oldest first. Without
`before` it returns the newest page. `limit` is at most 200.

`GET /v1/messages?after=<seq>&wait=25&activity=<version>` returns what is newer
than `seq`. With `wait` (seconds, at most 25) it holds the request until a new
message or a change of activity. Send back the last `activity.version` you saw,
so that a change between two requests is not missed.

`GET /v1/files/<message id>` returns the file attached to a message.

A message is
`{ seq, id, role: "owner" | "assistant", text, created_at, state?, error?, reply_to?, file?: { name, size } }`.
`activity` is `{ version, working, progress, turns }`. `progress` is a short
status text or `null`. `turns` lists `{ id, state, error? }` of all unfinished
questions and the 20 latest ones, so a client learns about a change without
reading old messages again. Errors are `{ "error": "<code>" }`.

## Not available yet

- Photos, files and voice messages from the owner.
- Importing the history of another app.
- Clearing the chat, and more than one person or profile.
- Reading and deleting memory records over this API. The agent can do both
  when asked in the chat.
