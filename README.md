# Local Agent

The browser app is in [`web/`](web/). It provides a private chat and coding UI for:

- Ollama through its local `/api/chat` endpoint.
- GGUF models through a local llama.cpp server's OpenAI-compatible endpoint.
- MediaPipe-compatible `.task` models running in the browser with WebGPU.

The existing Android native project is still in the root directory. For the browser version, follow the instructions in [`web/README.md`](web/README.md).

## Android installer

The **Install on Android** button in the browser app downloads the latest APK from the private GitHub release. Sign in to the repository account, download the APK, open it on Android, and approve Android's install prompt. Android may require allowing installs from the browser or file manager that opened the APK.

The `Build Android APK` GitHub Actions workflow builds an installable debug APK when Android project files change on `main`, and publishes the APK as the latest release asset. Debug APKs are for direct testing; installing a newer build signed by a different GitHub runner may require uninstalling the previous debug build first.

## Download bundles

- [Complete Assistant project (Android and web source)](downloads/local-agent-assistant.zip)
- [Security Agent web runtime](downloads/local-agent-security-agent.zip)

The Security Agent is integrated into the shared web runtime in `web/app.js`; its bundle includes the full runtime and standalone local scanner module.
