# Local Agent Web App

## Run

Serve this directory over localhost or HTTPS (the browser needs a secure context for folder access and WebGPU):

```sh
python3 -m http.server 8000
```

Open `http://localhost:8000` on the same device, or use an HTTPS deployment. The app can be installed from the browser as a PWA. No app server or package build is needed.
The **Install on Android** button downloads the latest APK from this project's private GitHub release; after downloading, open the APK and approve Android's install prompt.

Use **Assistant**, **Chat & code**, **Agents**, and **Instructor** tabs to switch between workspaces. The **Quick start** panel explains the setup, and **Test connection** checks the selected local server before you start chatting.

The **Install on Android** button downloads the latest APK from the private GitHub release. Sign in to the repository account, open the downloaded APK on Android, and approve the install prompt. Android may ask you to allow installs from the browser or file manager.

## Model backends

- **Ollama server:** enter the base URL and model name. Allow the web app's origin in Ollama's `OLLAMA_ORIGINS` setting.
- **llama.cpp server (GGUF):** run `llama-server` with your GGUF model and enter its base URL (default `http://127.0.0.1:8080`). The browser sends requests to its `/v1/chat/completions` endpoint. GGUF inference runs in that local server, not in the browser's JavaScript engine.
- **MediaPipe `.task`:** choose a compatible model file. MediaPipe's pinned JavaScript package and WASM are loaded from jsDelivr when this backend is used; model inference runs in the browser and requires WebGPU. Image input is passed to the model when it supports multimodal inference.

Prompts and project contents are sent only to the backend selected in the UI. The MediaPipe runtime code/WASM is the only external runtime download.

The **Local model library** accepts downloaded `.task` and `.gguf` files. Selecting a `.task` sets it as the in-browser model; it loads on the first chat turn. Selecting a GGUF switches to the llama.cpp server backend, but does not upload the model: start the local server with that GGUF file and point the app to the server. Added file references are held by the open page and need to be selected again after a reload.

## Coding workspace

Choose a folder to let the agent list and read project files. Browsers with the File System Access API can save an approved edit directly into that folder. Other browsers can import a directory and download each approved changed file for manual replacement. The agent has no shell access, and every file write requires pressing **Apply change**.

## Agent room

The Agent room includes built-in **General Assistant** and **Security Agent** participants plus 10 configurable seats. Connect each participant separately; each checks the selected route before joining. Changing the backend disconnects all participants so they can be checked against the new route. On each room message, connected agents take one turn in order: the General Assistant replies first, then the Security Agent, then configurable seats. Each sees earlier replies in the shared room transcript, letting the two built-in agents respond to one another. The General Assistant can inspect and propose edits only to supported source/config files whose path or filename includes `agent` in the selected project folder. Every proposed edit remains pending until you press **Apply change**; discard it to leave the file unchanged. Room turns do not run shell commands or initiate file scans; this is a bounded round per user message, not an autonomous agent loop.

## Instructor room

Enter instructions, a file name, and any extension, then generate the file using the currently selected model backend. Review and edit the result before downloading it. The model generates text content; arbitrary extensions work for text-based formats, but binary formats such as `.png` or `.docx` need a separate format-specific converter to produce valid files.

## Assistant

The **Assistant** tab has separate locally saved conversations, safe Markdown/code rendering, text and image attachments, and an optional Wikipedia search tool that returns linked sources. Text attachments and chat history are stored in this browser; attached files are sent only to the selected model backend. Images work with vision-capable Ollama and llama.cpp models, or multimodal MediaPipe `.task` models. Web search currently searches Wikipedia, not the entire web.

## Security Agent and local scanner

The **Scanner** section checks only files that you explicitly select, entirely on-device. It calculates SHA-256 for files up to 25 MB and checks a harmless EICAR test signature, file headers/extensions, a few suspicious text patterns, and executable file types. A scan is limited to 20 files at a time; archives are not unpacked. This is a small heuristic scanner, not a full antivirus, and “No known indicators” does not prove a file is safe.

The separate **Security Agent** has its own conversation and system instructions, distinct from the general Assistant. It can explain scanner reports or request a local scan, then use the selected Ollama, llama.cpp, or MediaPipe backend to discuss the report. Only the report and your messages go to that backend; file bytes are never sent. The scanner does not execute files or scan the whole device.

## Limitations

GGUF files are loaded by a local llama.cpp server rather than directly by the browser. The browser does not package or download models. Browser folder access, WebGPU availability, and local-server CORS permissions vary by browser and device.
