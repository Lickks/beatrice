---
id: attachments
title: Attaching files and images, and referencing code
summary: Paste / drag images and files onto the composer — they are uploaded into the session's workspace — and @-mention files already in it.
---
You can give the agent more than plain text. Because the agent runs on Beatrice Server, anything you attach is **uploaded into the session's workspace** first (see the Workspaces topic).

**Images:**

- **Paste** an image from the clipboard, or **drag** image files onto the composer.
- Accepted formats: **PNG, JPEG, WEBP, and GIF**.
- Thumbnails appear above the input; click one to open a full-screen lightbox preview (remove from there, or ESC to close).
- The image is both shown to the model inline and placed in the workspace, so the agent can open it again later.

**Other files:**

- Drop any other file on the composer and it is uploaded into the workspace's `uploads/` folder right away; the attachment then refers to it by its workspace path.
- The session must have a workspace bound — otherwise you're asked to pick one first.

**`@`-mention to reference files / directories / agents:**

- Type `@` to open the picker. It shows files, directories, and registered agents in one flat list.
- Scope: the picker scans the session's **workspace** — the same directory the agent works in.
- Matching is fuzzy, with a boost for prefix matches on the filename.

**Notes:**

- To let the agent work on a whole codebase, upload it as a workspace rather than attaching files one by one (see the Workspaces topic).
- Image attachments are sent with that user message only; they're not implicitly re-included on subsequent turns.
- The `@`-mention just inserts a reference string into your prompt — it's the agent's job to actually open / read the referenced item.
