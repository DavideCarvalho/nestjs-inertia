---
"@dudousxd/nestjs-inertia": patch
---

Server-rendered responses no longer serialize the page for a data script they never print: with a file root view, the server-rendered body already carries the page. With diagnostics listening (Telescope), an HTML response serializes its page once instead of twice. The bytes sent and the reported `pageBytes` are unchanged.
