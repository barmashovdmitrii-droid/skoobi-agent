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

Whoever holds the key is the owner. Requests from other web pages are refused:
any request with an `Origin` other than the server's own, or with a `Host`
other than `127.0.0.1` or `localhost`, gets `403`.

Use the socket where other apps share the loopback interface, as on Android:
any app could take the port first and read the key. The engine creates the
socket for its own user only (mode `0600`). Requests are the same HTTP. The
path may be at most 103 bytes long. A socket left behind by a crash is
replaced; a file or a socket in use is not.

## Chat window

The server also gives out a page with the chat (`packages/channel-local/web`),
which `skoobi chat window` opens in the browser. The page itself holds no data
and no key. It gets one like this:

1. A client that has the key sends `POST /v1/window` and gets `{ ticket }`.
   A ticket works once and for two minutes.
2. The client opens `http://127.0.0.1:<port>/#<ticket>`.
3. The page sends the ticket to `POST /v1/window/session`, the only request
   under `/v1` that needs no key, and gets `{ key }`. It keeps this key in the
   browser's storage and sends it as `Authorization: Bearer`.

The window key opens the same requests as the instance key. It is derived from
the instance key and stops working when that key changes. To sign out one
browser, delete its site data for this address. The window needs a port: with
`SKOOBI_LOCAL_CHAT_SOCKET` there is none for a browser to open.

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

`POST /v1/messages` with `{ "id": "<uuid>", "text": "...", "files"?, "reply_to"? }`
sends a message of up to 32,000 characters and returns
`202 { id, seq, duplicate }`. Create the id once per message and repeat the
request with the same id if the answer was lost: the message runs only once.
The same id with other content gets `409`. `files` lists up to 10 uploaded
files; the text may then be empty. `reply_to` is the id of a message the owner
quotes: the agent sees who wrote it, when, and its first 1,000 characters.

`PUT /v1/files/<uuid>?name=<file name>` uploads one file as the raw body, with
`Content-Length`, up to 20 MB. It returns `{ id, name, size, duplicate }` and
can be repeated with the same id. A file belongs to one message; one that no
message names is deleted after a day. The model looks at JPEG, PNG, GIF and
WebP pictures, at most three per question and 15 MB each, so convert HEIC
first. It gets the beginning of the text of common documents and can open the
file itself. Audio is not transcribed.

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

`GET /v1/files/<file id>` returns a file of a message.

A message is
`{ seq, id, role: "owner" | "assistant", text, created_at, state?, error?, reply_to?, files?: [{ id, name, size }] }`.
`activity` is `{ version, historyRevision, working, progress, turns }`.
`historyRevision` changes only when the chat is cleared, not when the service
restarts. When it changes, discard cached messages, quotes and uploads and
read the newest page again. Memory and unsent draft text stay. The window
keeps unconfirmed text only in the open tab, for manual review and resubmission.
It does not automatically retry, reuse a deleted file or restore a quote.

The window sends the optional `historyRevision` query parameter with
`POST /v1/messages`, `PUT /v1/files/<uuid>` and `DELETE /v1/messages`.
Requests for an earlier revision return `409 history_changed` instead of
running an old question again, saving an obsolete file or deleting new
messages. This includes uploads still in progress during a clear.

`progress` is a short status text or `null`.
`turns` lists `{ id, state, error? }` of all unfinished
questions and the 20 latest ones, so a client learns about a change without
reading old messages again. Errors are `{ "error": "<code>" }`.

## Old history

`POST /v1/import` with `{ "messages": [...] }` brings in the history of another
app, up to 200 messages and 8 MB per request. Send the oldest messages first.
A message is `{ id, role, text, created_at, private?, reply_to?, files? }` with
an own uuid, a UTC time such as `2026-11-01T10:00:00Z` that is not in the
future, and up to 100,000 characters. The answer is `{ imported, duplicates }`:
an id that is already there is skipped, so an interrupted import can be
repeated. If one message is wrong, none of the request is stored.

Imported messages appear before everything written in this chat, with a lower
`seq`, so read the history again from the newest page afterwards. The agent
sees them as earlier conversation and finds them in its history search. They
never start work. It is told that an old message had a file, but not what was in it.
A message with `private: true` is shown in the chat only and is never given to
the model.

`DELETE /v1/messages` clears the chat: its messages and files, and the engine's
copy together with the Codex conversation. It returns `409 busy` while a
question is unfinished or a scheduled task runs; stop it first. Memory stays. So
do scheduled tasks, the service logs, and the engine's event journal, which is
append-only and also holds message texts.

## Memory

`GET /v1/memory` returns `{ items }`, newest first. An item is
`{ id, kind, text, updated_at, type?, project?, status?, valid_until? }`:

| `kind` | What it is | Can be changed |
| --- | --- | --- |
| `fact` | One thing to remember. `type` is `fact`, `preference`, `decision` or `permission_note` | yes |
| `note` | A line the agent added to its memory files | yes, and it becomes a fact with a new id |
| `project` | A project card: `project` is its title, `text` its goal | only deleted, together with its facts |

A `preference` goes into every question. Other facts are added to questions
they relate to, and the agent can look up the rest.

- `POST /v1/memory` with `{ "id": "<uuid>", "text", "type"? }` adds a `fact`
  (the default) or a `preference` and returns the item. It can be repeated with
  the same id.
- `PATCH /v1/memory/<id>` with `{ "text", "type"? }` returns the changed item.
- `DELETE /v1/memory/<id>` returns `{ id, deleted: true }`.

Text is limited to 2,000 characters. Something that looks like a password or a
key gets `422 looks_secret`. `409 busy` means that the agent was writing to the
same file: repeat the request. Deleting a memory does not delete the messages
it came from, so the agent may still know it from the conversation. After the
first deleted fact or project, notes are no longer added to questions by
themselves; the agent still finds them by search.

## Long conversations

Each request to the model carries the whole conversation. When it has grown past
about 50,000 tokens and the chat has been quiet for ten minutes, or past 75,000
at any time, the next question starts a fresh conversation with the model. It
gets the instructions, the memory, up to 40 recent messages (fewer if they are
long) and up to 100 older short messages of the owner. Nothing is removed from
the chat: the agent finds the rest with its history search.

## Not available yet

- Voice messages from the owner.
- More than one person or profile.
