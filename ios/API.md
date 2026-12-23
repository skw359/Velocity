# What the app relies on in the server

For anyone changing the server or the app. The integration tests in `VelocityKit/Tests/VelocityKitTests/LiveServerTests.swift` exercise nearly all of this against the server in this repository.

## Sessions

- Cookie `velocity.sid`, set by `POST /login` (form-encoded) and `POST /api/signup` (JSON). The app stores its value and sends the `Cookie` header itself; there is no cookie jar.
- `GET /api/auth/bootstrap` (`{hasUsers, signupOpen}`) is also how the app recognises a Velocity server.
- **An ended session** is a 403 whose body is the plain text `Forbidden`, or, from `/content`, `/drive`, `/preview-cache` and `/logout`, a redirect to `/`. **A refused action** is a 403 with JSON `{error, message}`, or any other text. The app asks for the password on the first and shows the message of the second, so the difference matters.
- A 404 with `{error: "not_found"}` and no message is taken to mean the route doesn't exist: the server is older than the feature.
- Requests carry neither `Origin` nor `Sec-Fetch-Site`, which the cross-site check allows.

## Files

- `/content/<path>` and `/drive/<id>/<path>` for every single file: they send a length and accept ranges. `/api/download` does neither and is used only for folders as ZIPs.
- Form fields (multipart), not JSON: `POST /api/check-conflicts`, `POST /api/share`.
- Changes go through `POST /api/operations`, then `GET /api/operations/:id` until the status is `completed`, `failed`, `canceled` or `interrupted`.
- `GET /api/disk-usage` answers one JSON object a line and ends with `done`; without it the answer is treated as cut off.

## Uploads

- Each file gets its own `upload` operation, made when the file starts. (The web client makes one for a whole batch.)
- `POST /api/upload-chunk`: chunks of exactly 10 MiB (`CHUNK_SIZE` in `server/routes/uploads.js`, `ChunkPlan.chunkSize` here; they must change together), in order. An empty file is one empty chunk.
- A 409 with `offset` means "continue from there". `GET /api/upload-offset` gives the same number when resuming. The last chunk is always sent again after an interruption, since that is what puts the file in place.
- Replacing a file is the operation's `conflict: "replace"`; replacing a folder deletes the old one, to the trash, first.
- The server drops partial files after 24 idle hours. An operation that is gone or cancelled is made anew and the file starts over.

## Search

`POST /api/search-ticket`, then a WebSocket to `/?ticket=…`: `start_search` out; `search_results`, then `search_complete` or `search_error`, back. One connection a search; closing it stops the search.
