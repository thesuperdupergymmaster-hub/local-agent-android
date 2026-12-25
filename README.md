# Local Agent

The browser app is in [`web/`](web/). It provides a private chat and coding UI for:

- Ollama through its local `/api/chat` endpoint.
- GGUF models through a local llama.cpp server's OpenAI-compatible endpoint.
- MediaPipe-compatible `.task` models running in the browser with WebGPU.

The existing Android native project is still in the root directory. For the browser version, follow the instructions in [`web/README.md`](web/README.md).

## Download bundles

- [Complete Assistant project (Android and web source)](downloads/local-agent-assistant.zip)
- [Security Agent web runtime](downloads/local-agent-security-agent.zip)

The Security Agent is integrated into the shared web runtime in `web/app.js`; its bundle includes the full runtime and standalone local scanner module.
