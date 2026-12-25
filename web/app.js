import { formatScanReport, scanFiles } from "./scanner.js";

const $ = (id) => document.getElementById(id);
const backend = $("backend");
const endpoint = $("endpoint");
const modelInput = $("model");
const chat = $("chat");
const history = [];
const roomHistory = [];
const agentCodeExtensions = new Set([
  "bash", "bat", "c", "cc", "cfg", "conf", "config", "cpp", "cs", "css", "cjs",
  "go", "gradle", "h", "hpp", "html", "ini", "java", "js", "json", "jsonc", "jsx",
  "kt", "kts", "md", "mjs", "mts", "php", "properties", "ps1", "py", "pyw", "rb",
  "rs", "scala", "sh", "sql", "swift", "toml", "ts", "tsx", "txt", "xml", "yaml", "yml",
]);
const ignoredAgentPathParts = new Set([".git", "node_modules", "build", ".gradle"]);
const builtInRoomAgents = [
  { id: "general-assistant", kind: "assistant", name: "General Assistant", description: "Helpful chat and coding perspective", connected: false, connecting: false },
  { id: "security-agent", kind: "security", name: "Security Agent", description: "Security-focused perspective", connected: false, connecting: false },
];
const agents = Array.from({ length: 10 }, (_, index) => ({
  id: index + 1,
  name: `Agent ${index + 1}`,
  persona: "Helpful, thoughtful assistant",
  connected: false,
  connecting: false,
}));
const importedFiles = new Map();
let directoryHandle = null;
let taskModelFile = null;
let mediaPipeEngine = null;
const localModels = [];
let activeLocalModelId = null;
let assistantConversations = [];
let activeAssistantId = null;
let pendingAssistantFiles = [];
let selectedSecurityFiles = [];
let lastScanResults = [];
let securitySelectionId = null;
let lastScanSelectionId = null;
const securityAgentHistory = [];
let proposedEdit = null;
let busy = false;
let activeBackend = backend.value;

const systemPrompt = `You are a private coding and chat agent. For ordinary chat, answer naturally.
When using project tools, return exactly one JSON object:
{"type":"list_files"}
{"type":"read_file","path":"relative/path"}
{"type":"write_file","path":"relative/path","content":"complete file contents"}
Use only relative paths inside the selected project. Never ask for secrets or modify files outside it.
write_file proposes a complete file replacement; the user must approve before it is saved.
Do not claim a file was changed until the user applies the proposal.`;

function setStatus(text, state = "ready") {
  const badge = $("connectionBadge");
  badge.textContent = text;
  badge.className = `badge${state === "busy" ? " busy" : state === "error" ? " error" : ""}`;
}

function updateBackendUi() {
  const localTask = backend.value === "mediapipe";
  $("endpointGroup").hidden = localTask;
  $("modelGroup").hidden = localTask;
  $("testConnection").hidden = false;
  $("testConnection").textContent = localTask ? "Load local model" : "Test connection";
  if (backend.value === "ollama") {
    endpoint.value = endpoint.dataset.ollama || "http://127.0.0.1:11434";
    modelInput.value = modelInput.dataset.ollama || "qwen2.5-coder:7b";
    $("backendHelp").textContent = "Connects to Ollama's local /api/chat endpoint. Set OLLAMA_ORIGINS to allow this browser's origin.";
  } else if (backend.value === "llama") {
    endpoint.value = endpoint.dataset.llama || "http://127.0.0.1:8080";
    modelInput.value = modelInput.dataset.llama || "local-model";
    $("backendHelp").textContent = "GGUF runs in a local llama.cpp server. Start llama-server with your GGUF model and enter its base URL; chat uses its OpenAI-compatible /v1/chat/completions API.";
  } else {
    $("backendHelp").textContent = "Runs a compatible .task model from your local model library in this browser with MediaPipe WebGPU. Image input requires a multimodal .task model.";
  }
}

backend.addEventListener("change", () => {
  const hadConnectedAgents = [...builtInRoomAgents, ...agents].some((agent) => agent.connected);
  builtInRoomAgents.forEach((agent) => { agent.connected = false; });
  agents.forEach((agent) => { agent.connected = false; });
  if (activeBackend !== "mediapipe") {
    endpoint.dataset[activeBackend] = endpoint.value;
    modelInput.dataset[activeBackend] = modelInput.value;
  }
  activeBackend = backend.value;
  updateBackendUi();
  if (hadConnectedAgents) {
    renderAgentSlots();
    setStatus("Backend changed; reconnect room agents");
  }
});

$("testConnection").addEventListener("click", async () => {
  const button = $("testConnection");
  const previous = button.textContent;
  busy = true;
  updateRoomControls(true);
  button.textContent = "Testing…";
  setStatus("Connecting…", "busy");
  try {
    await verifyBackendConnection();
    setStatus(backend.value === "mediapipe" ? "Local model loaded" : "Model server connected");
  } catch (error) {
    setStatus(error.message || "Could not connect to the selected backend.", "error");
  } finally {
    busy = false;
    updateRoomControls(false);
    button.textContent = previous;
  }
});
updateBackendUi();

function formatFileSize(bytes) {
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function renderLocalModels() {
  const list = $("localModelList");
  list.replaceChildren();
  if (localModels.length === 0) {
    const empty = document.createElement("p");
    empty.className = "model-empty";
    empty.textContent = "No local models added yet.";
    list.append(empty);
    return;
  }
  for (const model of localModels) {
    const card = document.createElement("article");
    card.className = `model-card${model.id === activeLocalModelId ? " active" : ""}`;
    const info = document.createElement("div");
    info.className = "model-info";
    const name = document.createElement("div");
    name.className = "model-name";
    name.textContent = model.file.name;
    name.title = model.file.name;
    const meta = document.createElement("div");
    meta.className = "model-meta";
    meta.textContent = `${model.extension.toUpperCase()} · ${formatFileSize(model.file.size)}${
      model.extension === "gguf" ? " · llama.cpp server required" : " · browser inference"
    }`;
    info.append(name, meta);
    const useButton = document.createElement("button");
    useButton.type = "button";
    useButton.className = model.id === activeLocalModelId ? "secondary" : "";
    useButton.textContent = model.id === activeLocalModelId ? "Selected" : "Use model";
    useButton.disabled = model.id === activeLocalModelId;
    useButton.addEventListener("click", () => selectLocalModel(model));
    card.append(info, useButton);
    list.append(card);
  }
}

function selectLocalModel(model) {
  activeLocalModelId = model.id;
  if (model.extension === "task") {
    mediaPipeEngine?.close();
    mediaPipeEngine = null;
    taskModelFile = model.file;
    backend.value = "mediapipe";
    backend.dispatchEvent(new Event("change"));
    setStatus(`${model.file.name} selected; it loads when you chat`);
  } else {
    backend.value = "llama";
    backend.dispatchEvent(new Event("change"));
    setStatus("GGUF selected; start llama.cpp server with this model");
  }
  renderLocalModels();
}

$("addLocalModels").addEventListener("click", () => $("localModelFiles").click());
$("localModelFiles").addEventListener("change", (event) => {
  for (const file of event.target.files ?? []) {
    const extension = file.name.split(".").at(-1)?.toLowerCase();
    if (extension !== "gguf" && extension !== "task") continue;
    const existingIndex = localModels.findIndex((model) => model.file.name === file.name);
    const model = { id: existingIndex === -1 ? crypto.randomUUID() : localModels[existingIndex].id, file, extension };
    if (existingIndex === -1) localModels.push(model);
    else localModels[existingIndex] = model;
  }
  event.target.value = "";
  renderLocalModels();
  setStatus(`${localModels.length} local model${localModels.length === 1 ? "" : "s"} available`);
});
renderLocalModels();

function setMode(mode) {
  const isRoom = mode === "room";
  const isInstructor = mode === "instructor";
  const isAssistant = mode === "assistant";
  const isSecurity = mode === "security";
  $("workspace").hidden = isRoom || isInstructor || isAssistant || isSecurity;
  $("chatView").hidden = isRoom || isInstructor || isAssistant || isSecurity;
  $("agentRoom").hidden = !isRoom;
  $("instructorRoom").hidden = !isInstructor;
  $("assistantRoom").hidden = !isAssistant;
  $("securityRoom").hidden = !isSecurity;
  for (const [tab, selected] of [
    ["assistantTab", isAssistant],
    ["chatTab", !isRoom && !isInstructor && !isAssistant && !isSecurity],
    ["roomTab", isRoom],
    ["instructorTab", isInstructor],
    ["securityTab", isSecurity],
  ]) {
    $(tab).classList.toggle("active", selected);
    $(tab).setAttribute("aria-selected", String(selected));
  }
}

$("assistantTab").addEventListener("click", () => setMode("assistant"));
$("chatTab").addEventListener("click", () => setMode("chat"));
$("roomTab").addEventListener("click", () => setMode("room"));
 $("instructorTab").addEventListener("click", () => setMode("instructor"));
 $("securityTab").addEventListener("click", () => setMode("security"));
 const requestedMode = new URLSearchParams(location.search).get("tab");
 setMode(["assistant", "room", "instructor", "security"].includes(requestedMode) ? requestedMode : "chat");

 function currentAssistantConversation() {
   return assistantConversations.find((conversation) => conversation.id === activeAssistantId);
 }

 function appendInlineMarkdown(target, text) {
   const pattern = /`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*]+)\*\*/g;
   let cursor = 0;
   for (const match of text.matchAll(pattern)) {
     target.append(document.createTextNode(text.slice(cursor, match.index)));
     if (match[1]) {
       const code = document.createElement("code");
       code.className = "inline";
       code.textContent = match[1];
       target.append(code);
     } else if (match[2] && match[3]) {
       const link = document.createElement("a");
       link.href = match[3];
       link.target = "_blank";
       link.rel = "noopener noreferrer";
       link.textContent = match[2];
       target.append(link);
     } else if (match[4]) {
       const strong = document.createElement("strong");
       strong.textContent = match[4];
       target.append(strong);
     }
     cursor = match.index + match[0].length;
   }
   target.append(document.createTextNode(text.slice(cursor)));
 }

 function renderMarkdown(target, markdown) {
   const lines = markdown.split(/\r?\n/);
   for (let index = 0; index < lines.length;) {
     const line = lines[index];
     if (!line.trim()) {
       index++;
       continue;
     }
     if (line.startsWith("```")) {
       const codeLines = [];
       index++;
       while (index < lines.length && !lines[index].startsWith("```")) {
         codeLines.push(lines[index++]);
       }
       if (index < lines.length) index++;
       const pre = document.createElement("pre");
       const code = document.createElement("code");
       code.textContent = codeLines.join("\n");
       pre.append(code);
       target.append(pre);
       continue;
     }
     const heading = line.match(/^(#{1,3})\s+(.+)$/);
     if (heading) {
       const element = document.createElement(`h${heading[1].length}`);
       appendInlineMarkdown(element, heading[2]);
       target.append(element);
       index++;
       continue;
     }
     const listMatch = line.match(/^\s*(?:[-*]\s+|\d+\.\s+)/);
     if (listMatch) {
       const ordered = /^\s*\d+\.\s+/.test(line);
       const list = document.createElement(ordered ? "ol" : "ul");
       while (index < lines.length && /^\s*(?:[-*]\s+|\d+\.\s+)/.test(lines[index])) {
         const item = document.createElement("li");
         appendInlineMarkdown(item, lines[index].replace(/^\s*(?:[-*]\s+|\d+\.\s+)/, ""));
         list.append(item);
         index++;
       }
       target.append(list);
       continue;
     }
     const paragraphLines = [];
     while (index < lines.length && lines[index].trim() &&
       !/^```|^#{1,3}\s+|\s*(?:[-*]\s+|\d+\.\s+)/.test(lines[index])) {
       paragraphLines.push(lines[index++]);
     }
     const paragraph = document.createElement("p");
     appendInlineMarkdown(paragraph, paragraphLines.join("\n"));
     target.append(paragraph);
   }
 }

 function renderAssistantConversation() {
   const conversation = currentAssistantConversation();
   const transcript = $("assistantMessages");
   transcript.replaceChildren();
   if (!conversation || conversation.messages.length === 0) {
     const welcome = document.createElement("div");
     welcome.className = "assistant-welcome";
     const title = document.createElement("h2");
     title.textContent = "How can I help?";
     const description = document.createElement("p");
     description.textContent = "Ask questions, request code, attach text or images, or enable Wikipedia search.";
     welcome.append(title, description);
     transcript.append(welcome);
   } else {
     for (const message of conversation.messages) {
       if (message.kind === "web-search") {
         const result = document.createElement("div");
         result.className = "assistant-message assistant-sources";
         const title = document.createElement("strong");
         title.textContent = `Wikipedia results for “${message.query}”`;
         result.append(title);
         for (const source of message.sources ?? []) {
           const item = document.createElement("div");
           const link = document.createElement("a");
           link.href = source.url;
           link.target = "_blank";
           link.rel = "noopener noreferrer";
           link.textContent = source.title;
           const summary = document.createElement("p");
           summary.textContent = source.summary;
           item.append(link, summary);
           result.append(item);
         }
         transcript.append(result);
         continue;
       }
       const messageElement = document.createElement("article");
       messageElement.className = `assistant-message ${message.role === "user" ? "user" : message.role === "error" ? "error" : "agent"}`;
       if (message.role === "assistant") renderMarkdown(messageElement, message.content);
       else messageElement.textContent = message.displayContent ?? message.content;
       if (message.attachments?.length) {
         const attachmentLine = document.createElement("p");
         attachmentLine.textContent = `Attachments: ${message.attachments.join(", ")}`;
         messageElement.append(attachmentLine);
       }
       transcript.append(messageElement);
     }
   }
   transcript.scrollTop = transcript.scrollHeight;
   renderAssistantConversationList();
 }

 function renderAssistantConversationList() {
   const list = $("assistantConversationList");
   list.replaceChildren();
   for (const conversation of assistantConversations) {
     const button = document.createElement("button");
     button.type = "button";
     button.className = `conversation-item${conversation.id === activeAssistantId ? " active" : ""}`;
     button.textContent = conversation.title || "New chat";
     button.title = button.textContent;
     button.addEventListener("click", () => {
       activeAssistantId = conversation.id;
       renderAssistantConversation();
     });
     list.append(button);
   }
 }

 function persistAssistantConversations() {
   try {
     localStorage.setItem("local-agent-assistant-chats", JSON.stringify(assistantConversations.slice(0, 30)));
   } catch (error) {
     setStatus(`Could not save chat history: ${error.message}`, "error");
   }
 }

 function createAssistantConversation() {
   const conversation = {
     id: crypto.randomUUID(),
     title: "New chat",
     updatedAt: Date.now(),
     messages: [],
   };
   assistantConversations.unshift(conversation);
   assistantConversations = assistantConversations.slice(0, 30);
   activeAssistantId = conversation.id;
   persistAssistantConversations();
   renderAssistantConversation();
 }

 function loadAssistantConversations() {
   try {
     const saved = JSON.parse(localStorage.getItem("local-agent-assistant-chats") || "[]");
     if (Array.isArray(saved)) {
       assistantConversations = saved.filter((item) =>
         item && typeof item.id === "string" && Array.isArray(item.messages)
       ).slice(0, 30);
     }
   } catch (error) {
     setStatus(`Could not read saved chats: ${error.message}`, "error");
   }
   if (assistantConversations.length === 0) createAssistantConversation();
   else {
     activeAssistantId = assistantConversations[0].id;
     renderAssistantConversation();
   }
 }

 function renderPendingAssistantFiles() {
   const container = $("assistantAttachments");
   container.replaceChildren();
   container.hidden = pendingAssistantFiles.length === 0;
   for (const [index, file] of pendingAssistantFiles.entries()) {
     const chip = document.createElement("span");
     chip.className = "attachment-chip";
     chip.textContent = file.name;
     const remove = document.createElement("button");
     remove.type = "button";
     remove.textContent = "×";
     remove.setAttribute("aria-label", `Remove ${file.name}`);
     remove.addEventListener("click", () => {
       pendingAssistantFiles.splice(index, 1);
       renderPendingAssistantFiles();
     });
     chip.append(remove);
     container.append(chip);
   }
 }

 loadAssistantConversations();

 function renderSecurityFileList() {
   const list = $("securityFileList");
   list.replaceChildren();
   for (const file of selectedSecurityFiles) {
     const row = document.createElement("div");
     row.className = "security-file";
     const name = document.createElement("span");
     name.textContent = file.name;
     const size = document.createElement("span");
     size.textContent = formatFileSize(file.size);
     row.append(name, size);
     list.append(row);
   }
   $("securityFileStatus").textContent = selectedSecurityFiles.length
     ? `${selectedSecurityFiles.length} file${selectedSecurityFiles.length === 1 ? "" : "s"} selected`
     : "No files selected";
   $("runSecurityScan").disabled = selectedSecurityFiles.length === 0;
   $("askAssistantAboutScan").disabled = lastScanResults.length === 0;
 }

 function renderSecurityResults(results) {
   const container = $("securityResults");
   container.replaceChildren();
   for (const result of results) {
     const card = document.createElement("article");
     const tone = result.status === "Test signature found"
       ? "detected"
       : result.status === "Review recommended"
         ? "suspicious"
         : result.partial
           ? "partial"
           : "";
     card.className = `scan-result ${tone}`;
     const heading = document.createElement("h3");
     heading.textContent = `${result.status} — ${result.name}`;
     const details = document.createElement("p");
     details.textContent = `${result.fileType}; ${formatFileSize(result.size)}; SHA-256: ${result.sha256 ?? "not calculated"}`;
     card.append(heading, details);
     for (const finding of result.findings.length
       ? result.findings
       : ["No configured indicator matched. This does not prove the file is safe."]) {
       const line = document.createElement("p");
       line.textContent = finding;
       card.append(line);
     }
     container.append(card);
   }
   $("askAssistantAboutScan").disabled = results.length === 0;
 }

 async function performLocalScan() {
   if (selectedSecurityFiles.length === 0) throw new Error("Select at least one file to scan.");
   lastScanResults = await scanFiles(selectedSecurityFiles);
   lastScanSelectionId = securitySelectionId;
   renderSecurityResults(lastScanResults);
   return lastScanResults;
 }

 function addSecurityReportToAgent(results) {
   const report = formatScanReport(results);
   securityAgentHistory.push({
     role: "user",
     kind: "security-scan",
     selectionId: lastScanSelectionId,
     content: `On-device static scan report (limited checks; not proof of safety):\n${report}`,
   });
   renderSecurityAgentMessages();
 }

 function renderSecurityAgentMessages() {
   const container = $("securityAgentMessages");
   container.replaceChildren();
   if (securityAgentHistory.length === 0) {
     const welcome = document.createElement("p");
     welcome.className = "security-agent-welcome";
     welcome.textContent = "Ask for a scan or for help understanding the latest report.";
     container.append(welcome);
     return;
   }
   for (const message of securityAgentHistory) {
     const element = document.createElement("article");
     element.className = `security-agent-message ${message.role === "user" ? "user" : message.role === "error" ? "error" : "agent"}`;
     if (message.kind === "security-scan") {
       const title = document.createElement("strong");
       title.textContent = "Local scanner report";
       const report = document.createElement("pre");
       report.textContent = message.content;
       element.append(title, report);
     } else if (message.role === "assistant") {
       renderMarkdown(element, message.content);
     } else {
       element.textContent = message.content;
     }
     container.append(element);
   }
   container.scrollTop = container.scrollHeight;
 }

 function securityAgentPrompt(allowScan = true) {
   return [
     "You are the separate Security Agent for this app. Use the local scanner when the user asks to scan selected files.",
     "When the user explicitly asks for a scan and files are selected, return exactly {\"type\":\"scan_selected_files\"}; the app scans locally and gives you a report. Never execute, delete, or upload files. Never say a file is safe; explain that no known indicators is not proof of safety.",
     allowScan && selectedSecurityFiles.length > 0
       ? "Files are selected and may be scanned if explicitly requested."
       : "Do not request a scan in this response; explain available reports or answer the user's question.",
   ].join("\n\n");
 }

 async function requestSecurityAgent(allowScan = true) {
   const instructions = securityAgentPrompt(allowScan);
   const messages = securityAgentHistory
     .filter((message) => message.role === "user" || message.role === "assistant")
     .map(({ role, content }) => ({ role, content }));
   if (backend.value === "ollama") return requestOllamaWith(messages, instructions);
   if (backend.value === "llama") return requestLlamaServerWith(messages, instructions);
   return requestMediaPipeWith(messages, instructions);
 }

 async function runSecurityAgentTurn() {
   const answer = await requestSecurityAgent();
   if (parseToolAction(answer)?.type === "scan_selected_files") {
     if (selectedSecurityFiles.length === 0) throw new Error("Select files in the Scanner tab before asking for a scan.");
     const results = await performLocalScan();
     addSecurityReportToAgent(results);
     const finalAnswer = await requestSecurityAgent(false);
     if (parseToolAction(finalAnswer)?.type === "scan_selected_files") {
       throw new Error("The Security Agent requested another scan. Ask it to explain the report instead.");
     }
     securityAgentHistory.push({ role: "assistant", content: finalAnswer });
   } else {
     securityAgentHistory.push({ role: "assistant", content: answer });
   }
   renderSecurityAgentMessages();
 }

 $("selectScanFiles").addEventListener("click", () => $("securityFiles").click());
 $("securityFiles").addEventListener("change", (event) => {
   selectedSecurityFiles = Array.from(event.target.files ?? []);
   securitySelectionId = crypto.randomUUID();
   lastScanSelectionId = null;
   lastScanResults = [];
   $("securityResults").replaceChildren();
   renderSecurityFileList();
   event.target.value = "";
 });

 $("runSecurityScan").addEventListener("click", async () => {
   if (busy) return;
   busy = true;
   updateRoomControls(true);
   $("runSecurityScan").textContent = "Scanning…";
   setStatus("Scanning selected files on this device…", "busy");
   try {
     await performLocalScan();
     addSecurityReportToAgent(lastScanResults);
     setStatus("Local scan complete");
   } catch (error) {
     setStatus(error.message || "Could not scan selected files.", "error");
   } finally {
     busy = false;
     $("runSecurityScan").textContent = "Scan selected files";
     updateRoomControls(false);
   }
 });

 $("askAssistantAboutScan").addEventListener("click", () => {
   if (lastScanResults.length === 0) return;
   $("securityAgentPrompt").value = "Explain the latest local scan report. Be clear that these limited checks cannot prove a file is safe.";
   $("securityAgentComposer").requestSubmit();
 });

 $("securityAgentComposer").addEventListener("submit", async (event) => {
   event.preventDefault();
   if (busy) return;
   const prompt = $("securityAgentPrompt").value.trim();
   if (!prompt) return;
   securityAgentHistory.push({ role: "user", content: prompt });
   $("securityAgentPrompt").value = "";
   renderSecurityAgentMessages();
   busy = true;
   updateRoomControls(true);
   setStatus("Security Agent is thinking…", "busy");
   try {
     await runSecurityAgentTurn();
     setStatus("Security Agent ready");
   } catch (error) {
     securityAgentHistory.push({ role: "error", content: error.message || "Security Agent request failed." });
     renderSecurityAgentMessages();
     setStatus(error.message || "Security Agent request failed.", "error");
   } finally {
     busy = false;
     updateRoomControls(false);
   }
 });

 $("newAssistantChat").addEventListener("click", () => {
   pendingAssistantFiles = [];
   renderPendingAssistantFiles();
   createAssistantConversation();
 });

 $("attachFiles").addEventListener("click", () => $("assistantFiles").click());
 $("assistantFiles").addEventListener("change", (event) => {
   pendingAssistantFiles.push(...Array.from(event.target.files ?? []));
   event.target.value = "";
   renderPendingAssistantFiles();
 });

 $("assistantComposer").addEventListener("submit", async (event) => {
   event.preventDefault();
   if (busy) return;
   const prompt = $("assistantPrompt").value.trim();
   if (!prompt) return;

   busy = true;
   updateRoomControls(true);
   setStatus("Preparing your message…", "busy");
   $("assistantSend").disabled = true;
   try {
     const prepared = await prepareAssistantAttachments(pendingAssistantFiles, prompt);
     const conversation = currentAssistantConversation();
     if (!conversation) throw new Error("Create a chat before sending a message.");
     const message = {
       role: "user",
       content: prepared.content,
       displayContent: prompt,
       attachments: prepared.attachmentNames,
     };
     conversation.messages.push(message);
     if (conversation.title === "New chat") {
       conversation.title = prompt.slice(0, 42) || "New chat";
     }
     conversation.updatedAt = Date.now();
     assistantConversations.sort((first, second) => second.updatedAt - first.updatedAt);
     $("assistantPrompt").value = "";
     pendingAssistantFiles = [];
     renderPendingAssistantFiles();
     renderAssistantConversation();
     persistAssistantConversations();
     setStatus("Assistant is thinking…", "busy");
     await runAssistantTurn(conversation, prepared.images, $("webSearch").checked);
     conversation.updatedAt = Date.now();
     renderAssistantConversation();
     persistAssistantConversations();
     setStatus("Ready");
   } catch (error) {
     const conversation = currentAssistantConversation();
     if (conversation) {
       conversation.messages.push({ role: "error", content: error.message || "The assistant request failed." });
       renderAssistantConversation();
       persistAssistantConversations();
     }
     setStatus(error.message || "The assistant request failed.", "error");
   } finally {
     busy = false;
     $("assistantSend").disabled = false;
     updateRoomControls(false);
   }
 });

function addMessage(role, text) {
  const welcome = chat.querySelector(".welcome");
  if (welcome) welcome.remove();
  const article = document.createElement("article");
  article.className = `message ${role}`;
  const speaker = document.createElement("div");
  speaker.className = "speaker";
  speaker.textContent = role === "user" ? "You" : role === "error" ? "Error" : "Agent";
  const body = document.createElement("div");
  body.textContent = text;
  article.append(speaker, body);
  chat.append(article);
  chat.scrollTop = chat.scrollHeight;
}

function setBusy(next, text = next ? "Working…" : "Ready") {
  busy = next;
  $("send").disabled = next;
  $("prompt").disabled = next;
  updateRoomControls(next);
  setStatus(text, next ? "busy" : "ready");
}

function safePath(path) {
  if (typeof path !== "string" || !path.trim() || path.startsWith("/") || path.includes("\\")) {
    throw new Error("The agent supplied an invalid project path.");
  }
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Project paths must stay inside the selected folder.");
  }
  return parts;
}

function isAgentCodePath(path) {
  const parts = safePath(path);
  if (parts.some((part) => part.startsWith(".") || ignoredAgentPathParts.has(part))) return false;
  const extension = parts.at(-1).split(".").at(-1)?.toLowerCase() ?? "";
  return parts.some((part) => part.toLowerCase().includes("agent")) && agentCodeExtensions.has(extension);
}

function assertAgentCodePath(path) {
  if (!isAgentCodePath(path)) {
    throw new Error('Agent Room edits are limited to source/config files with "agent" in the path or filename.');
  }
}

async function getDirectory(pathParts, create = false) {
  if (!directoryHandle) return null;
  let current = directoryHandle;
  for (const part of pathParts) {
    current = await current.getDirectoryHandle(part, { create });
  }
  return current;
}

async function listWorkspace() {
  if (!directoryHandle && importedFiles.size === 0) throw new Error("Choose a project folder first.");
  const paths = [];
  if (directoryHandle) {
    const ignored = new Set([".git", "node_modules", "build", ".gradle"]);
    async function walk(dir, prefix = "", depth = 0) {
      if (depth > 6 || paths.length >= 200) return;
      for await (const [name, handle] of dir.entries()) {
        if (ignored.has(name) || name.startsWith(".")) continue;
        const path = prefix ? `${prefix}/${name}` : name;
        paths.push(handle.kind === "directory" ? `${path}/` : path);
        if (handle.kind === "directory") await walk(handle, path, depth + 1);
        if (paths.length >= 200) break;
      }
    }
    await walk(directoryHandle);
  } else {
    for (const path of importedFiles.keys()) {
      if (!path.split("/").some((part) => [".git", "node_modules", "build", ".gradle"].includes(part))) {
        paths.push(path);
      }
      if (paths.length >= 200) break;
    }
  }
  return paths.join("\n") || "(The selected folder is empty.)";
}

async function listAgentWorkspace() {
  if (!directoryHandle && importedFiles.size === 0) throw new Error("Choose a project folder first.");
  const paths = [];
  if (directoryHandle) {
    let visited = 0;
    async function walk(dir, prefix = "", depth = 0) {
      if (depth > 6 || paths.length >= 200 || visited >= 10_000) return;
      for await (const [name, handle] of dir.entries()) {
        visited++;
        if (ignoredAgentPathParts.has(name) || name.startsWith(".")) continue;
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "directory") {
          if (safePath(path).some((part) => part.toLowerCase().includes("agent"))) paths.push(`${path}/`);
          await walk(handle, path, depth + 1);
        } else if (isAgentCodePath(path)) {
          paths.push(path);
        }
        if (paths.length >= 200 || visited >= 10_000) break;
      }
    }
    await walk(directoryHandle);
  } else {
    for (const path of importedFiles.keys()) {
      if (isAgentCodePath(path)) paths.push(path);
      if (paths.length >= 200) break;
    }
  }
  return paths.join("\n") || '(No source/config files with "agent" in the path or filename were found.)';
}

async function readWorkspaceFile(path) {
  const parts = safePath(path);
  if (directoryHandle) {
    const parent = await getDirectory(parts.slice(0, -1));
    const fileHandle = await parent.getFileHandle(parts.at(-1));
    const file = await fileHandle.getFile();
    return (await file.text()).slice(0, 24000);
  }
  const file = importedFiles.get(path);
  if (!file) throw new Error(`File not found: ${path}`);
  return (await file.text()).slice(0, 24000);
}

function parseToolAction(answer) {
  const clean = answer.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (!clean.startsWith("{")) return null;
  try {
    const value = JSON.parse(clean);
    return typeof value.type === "string" ? value : null;
  } catch {
    return null;
  }
}

function showProposedEdit(path, content, source) {
  proposedEdit = { path, content, source };
  $("proposalPath").textContent = path;
  $("proposalContent").textContent = content;
  $("proposal").hidden = false;
  setStatus("Review proposed edit");
}

async function requestOllama() {
  return requestOllamaWith(history, systemPrompt);
}

async function requestOllamaWith(messages, instructions, imageAttachments = []) {
  const requestMessages = messages.map((message) => ({
    role: message.role,
    content: message.content,
    isWebSearch: message.kind === "web-search",
  }));
  if (imageAttachments.length) {
    const lastUserMessage = [...requestMessages].reverse().find(
      (message) => message.role === "user" && !message.isWebSearch
    );
    if (lastUserMessage) lastUserMessage.images = imageAttachments.map((image) => image.base64);
  }
  const url = `${endpoint.value.trim().replace(/\/+$/, "")}/api/chat`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: modelInput.value.trim(),
      stream: false,
      messages: [
        { role: "system", content: instructions },
        ...requestMessages.map(({ role, content, images }) => ({ role, content, ...(images ? { images } : {}) })),
      ],
    }),
  });
  const payload = await readResponse(response);
  return payload.message?.content ?? "";
}

async function requestLlamaServer() {
  return requestLlamaServerWith(history, systemPrompt);
}

async function requestLlamaServerWith(messages, instructions, imageAttachments = []) {
  const base = endpoint.value.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  const requestMessages = messages.map((message) => ({
    role: message.role,
    content: message.content,
    isWebSearch: message.kind === "web-search",
  }));
  if (imageAttachments.length) {
    const lastUserMessage = [...requestMessages].reverse().find(
      (message) => message.role === "user" && !message.isWebSearch
    );
    if (lastUserMessage) {
      lastUserMessage.content = [
        { type: "text", text: lastUserMessage.content },
        ...imageAttachments.map((image) => ({
          type: "image_url",
          image_url: { url: `data:${image.type};base64,${image.base64}` },
        })),
      ];
    }
  }
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: modelInput.value.trim() || "local-model",
      stream: false,
      messages: [
        { role: "system", content: instructions },
        ...requestMessages.map(({ role, content }) => ({ role, content })),
      ],
    }),
  });
  const payload = await readResponse(response);
  return payload.choices?.[0]?.message?.content ?? "";
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error.name === "AbortError") throw new Error("Connection timed out.");
    if (error instanceof TypeError) {
      throw new Error("Could not reach server. Check its URL, network access, and CORS settings.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function verifyBackendConnection() {
  if (backend.value === "mediapipe") {
    await ensureMediaPipeEngine();
    return;
  }

  const base = endpoint.value.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  const isOllama = backend.value === "ollama";
  const response = await fetchWithTimeout(
    `${base}${isOllama ? "/api/tags" : "/health"}`
  );
  if (!response.ok) throw new Error(`Server returned HTTP ${response.status}.`);

  if (isOllama) {
    const payload = await response.json();
    const available = Array.isArray(payload.models) ? payload.models.map((item) => item.name) : [];
    const requested = modelInput.value.trim();
    if (!available.includes(requested) && !available.includes(`${requested}:latest`)) {
      throw new Error(
        available.length
          ? `Model "${requested}" isn't available in Ollama. Available: ${available.join(", ")}`
          : "Ollama is reachable, but it returned no installed models."
      );
    }
  }
}

async function readResponse(response) {
  const text = await response.text();
  if (!response.ok) throw new Error(`Local model server returned HTTP ${response.status}: ${text.slice(0, 400)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The local model server returned an invalid response.");
  }
}

async function requestMediaPipe() {
  return requestMediaPipeWith(history, systemPrompt);
}

async function requestMediaPipeWith(messages, instructions, imageAttachments = []) {
  await ensureMediaPipeEngine();
  const transcript = [
    instructions,
    ...messages.slice(-20).map((item) => `${item.role === "assistant" ? "Assistant" : "User"}:\n${item.content}`),
    "Assistant:",
  ].join("\n\n").slice(-18000);
  if (imageAttachments.length === 0) return await mediaPipeEngine.generateResponse(transcript);

  const imageBitmaps = await Promise.all(imageAttachments.map(({ file }) => createImageBitmap(file)));
  try {
    return await mediaPipeEngine.generateResponse([
      transcript,
      ...imageBitmaps.map((imageSource) => ({ imageSource })),
    ]);
  } finally {
    imageBitmaps.forEach((image) => image.close());
  }
}

async function ensureMediaPipeEngine() {
  if (!taskModelFile) throw new Error("Add and select a compatible MediaPipe .task model first.");
  if (!mediaPipeEngine) {
    if (!("gpu" in navigator)) throw new Error("This browser does not support WebGPU required by MediaPipe LLM Inference.");
    setStatus("Loading MediaPipe…", "busy");
    const { FilesetResolver, LlmInference } = await import(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-genai@0.10.30/+esm"
    );
    const wasm = await FilesetResolver.forGenAiTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-genai@0.10.30/wasm"
    );
    const modelBytes = new Uint8Array(await taskModelFile.arrayBuffer());
    mediaPipeEngine = await LlmInference.createFromOptions(wasm, {
      baseOptions: { modelAssetBuffer: modelBytes },
      maxNumImages: 5,
    });
  }
}

async function requestModel() {
  if (backend.value === "ollama") return requestOllama();
  if (backend.value === "llama") return requestLlamaServer();
  return requestMediaPipe();
}

async function requestInstructorModel(instructions, prompt) {
  const messages = [{
    role: "user",
    content: `Create the complete contents for the requested file.\nFile name: ${instructions.filename}\nFile extension: .${instructions.extension}\nUser instructions:\n${prompt}`,
  }];
  const system = `You generate files from user instructions. Return only the complete text content that belongs in the requested file. Do not add a preface, explanation, or Markdown fences. Follow the requested format and extension exactly. If requirements are ambiguous, make a reasonable choice and produce the file contents.`;
  if (backend.value === "ollama") return requestOllamaWith(messages, system);
  if (backend.value === "llama") return requestLlamaServerWith(messages, system);
  return requestMediaPipeWith(messages, system);
}

async function requestRoomAgent(agent) {
  const roomRules = "You are responding as a participant in a shared chat. Respond to the latest message and any earlier room replies. Keep your turn concise and do not claim to have performed actions.";
  if (agent.kind === "assistant") return requestRoomAssistantWithTools(roomRules);

  let instructions;
  if (agent.kind === "security") {
    instructions = `${securityAgentPrompt(false)}\n\n${roomRules} Do not output tool-call JSON. You are the Security Agent; focus on security implications and do not claim to scan files from the room.`;
  } else {
    instructions = `${systemPrompt}\n\nYou are ${agent.name}. Your role/persona: ${agent.persona}. ${roomRules} Do not output project-tool JSON in this room.`;
  }
  if (backend.value === "ollama") return requestOllamaWith(roomHistory, instructions);
  if (backend.value === "llama") return requestLlamaServerWith(roomHistory, instructions);
  return requestMediaPipeWith(roomHistory, instructions);
}

function agentRoomSystemPrompt(roomRules) {
  return [
    assistantSystemPrompt(false),
    "You are the General Assistant in the Agent Room. You may help repair agent source/config files in the selected project folder.",
    'For project work, return exactly one JSON object: {"type":"list_files"}, {"type":"read_file","path":"relative/path"}, or {"type":"write_file","path":"relative/path","content":"complete file contents"}.',
    'Only list, read, or propose edits for files whose path or filename contains "agent" (case-insensitive) and whose extension is a supported source/config text type. Never access files outside the selected folder.',
    "A write_file action only creates a review proposal. Never claim a change was saved until the user presses Apply change. If no eligible project file is available, ask the user to choose a project folder or provide an eligible path.",
    roomRules,
  ].join("\n\n");
}

async function requestRoomAssistantWithTools(roomRules) {
  const messages = roomHistory.map(({ role, content }) => ({ role, content }));
  const instructions = agentRoomSystemPrompt(roomRules);
  for (let toolDepth = 0; toolDepth <= 3; toolDepth++) {
    let answer;
    if (backend.value === "ollama") answer = await requestOllamaWith(messages, instructions);
    else if (backend.value === "llama") answer = await requestLlamaServerWith(messages, instructions);
    else answer = await requestMediaPipeWith(messages, instructions);

    const action = parseToolAction(answer);
    if (!action) return answer;
    if (toolDepth === 3) return "I reached the project-inspection limit for this turn. Ask me to continue.";

    let result;
    if (action.type === "list_files") {
      result = await listAgentWorkspace();
    } else if (action.type === "read_file") {
      assertAgentCodePath(action.path);
      result = await readWorkspaceFile(action.path);
      result = `Contents of ${action.path}:\n${result}`;
    } else if (action.type === "write_file") {
      assertAgentCodePath(action.path);
      if (typeof action.content !== "string") throw new Error("The proposed file content was invalid.");
      showProposedEdit(action.path, action.content, "room");
      return `I prepared a proposal for ${action.path}. Review it below and choose Apply change or Discard.`;
    } else {
      return answer;
    }

    messages.push({ role: "assistant", content: answer });
    messages.push({ role: "user", content: result });
  }
  return "I reached the project-inspection limit for this turn. Ask me to continue.";
}

function assistantSystemPrompt(searchEnabled) {
  return [
    "You are a helpful assistant. Use Markdown for clear answers and fenced code blocks for code.",
    searchEnabled
      ? 'For current information, request a web search by returning only JSON: {"type":"web_search","query":"short query"}. After search results arrive, answer with citations as Markdown links using the exact source URLs.'
      : "Do not request web search; answer using your knowledge and say when information may be out of date.",
  ].join("\n\n");
}

async function requestAssistantModel(conversation, imageAttachments, searchEnabled) {
  const messages = conversation.messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({ role: message.role, content: message.content, kind: message.kind }));
  const instructions = assistantSystemPrompt(searchEnabled);
  if (backend.value === "ollama") {
    return requestOllamaWith(messages, instructions, imageAttachments);
  }
  if (backend.value === "llama") {
    return requestLlamaServerWith(messages, instructions, imageAttachments);
  }
  return requestMediaPipeWith(messages, instructions, imageAttachments);
}

async function searchWikipedia(query) {
  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("list", "search");
  url.searchParams.set("srsearch", query);
  url.searchParams.set("srlimit", "5");
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");
  const response = await fetchWithTimeout(url.toString());
  if (!response.ok) throw new Error(`Wikipedia search returned HTTP ${response.status}.`);
  const payload = await response.json();
  return (payload.query?.search ?? []).map((item) => {
    const title = item.title;
    const summary = new DOMParser().parseFromString(item.snippet ?? "", "text/html").body.textContent ?? "";
    return {
      title,
      summary,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replaceAll(" ", "_"))}`,
    };
  });
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

async function prepareAssistantAttachments(files, prompt) {
  const textExtensions = new Set([
    "txt", "md", "csv", "json", "html", "xml", "js", "ts", "tsx", "jsx",
    "py", "kt", "java", "css", "yaml", "yml", "toml", "log", "sql", "sh",
  ]);
  const textParts = [];
  const images = [];
  let totalTextBytes = 0;
  let totalImageBytes = 0;
  const attachmentNames = [];
  if (files.filter((file) => file.type.startsWith("image/")).length > 5) {
    throw new Error("Attach no more than five images per message.");
  }
  for (const file of files) {
    attachmentNames.push(file.name);
    if (file.type.startsWith("image/")) {
      if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name} exceeds the 10 MB image limit.`);
      totalImageBytes += file.size;
      if (totalImageBytes > 20 * 1024 * 1024) throw new Error("Images are limited to 20 MB total per message.");
      const dataUrl = await readAsDataUrl(file);
      images.push({ name: file.name, type: file.type, base64: dataUrl.split(",", 2)[1], file });
      continue;
    }
    const extension = file.name.split(".").at(-1)?.toLowerCase();
    if (!file.type.startsWith("text/") && !textExtensions.has(extension)) {
      throw new Error(`${file.name} is not a supported text or image attachment.`);
    }
    if (file.size > 256 * 1024 || totalTextBytes + file.size > 512 * 1024) {
      throw new Error("Text attachments are limited to 256 KB each and 512 KB total per message.");
    }
    totalTextBytes += file.size;
    textParts.push(`\n\n--- Attached file: ${file.name} ---\n${await file.text()}`);
  }
  return {
    content: `${prompt}${textParts.join("")}${images.map((image) => `\n[Image attached: ${image.name}]`).join("")}`,
    images,
    attachmentNames,
  };
}

async function runAssistantTurn(conversation, images, searchEnabled) {
  const searchLimit = 2;
  let searches = 0;
  while (true) {
    const answer = await requestAssistantModel(conversation, images, searchEnabled);
    const action = parseToolAction(answer);
    if (action?.type !== "web_search" || !searchEnabled) {
      conversation.messages.push({ role: "assistant", content: answer });
      break;
    }
    if (searches >= searchLimit) {
      conversation.messages.push({
        role: "user",
        content: "Search limit reached. Use the sources already provided and answer now without requesting more searches.",
      });
      const finalAnswer = await requestAssistantModel(conversation, [], false);
      conversation.messages.push({ role: "assistant", content: finalAnswer });
      break;
    }
    const query = typeof action.query === "string" ? action.query.trim().slice(0, 200) : "";
    if (!query) throw new Error("The assistant returned an empty web search query.");
    const sources = await searchWikipedia(query);
    const resultText = sources.length
      ? sources.map((source) => `- ${source.title}: ${source.summary} (${source.url})`).join("\n")
      : "No Wikipedia results found.";
    conversation.messages.push({
      role: "user",
      kind: "web-search",
      query,
      sources,
      content: `Wikipedia search results for "${query}":\n${resultText}`,
    });
    searches++;
    renderAssistantConversation();
    persistAssistantConversations();
  }
}

async function runAgent(toolDepth = 0) {
  const answer = await requestModel();
  history.push({ role: "assistant", content: answer });
  const action = parseToolAction(answer);
  if (!action) {
    addMessage("agent", answer);
    return;
  }
  if (toolDepth >= 3 && ["list_files", "read_file"].includes(action.type)) {
    const limitMessage = "Tool limit reached. Ask for the next step.";
    addMessage("agent", limitMessage);
    return;
  }
  if (action.type === "list_files") {
    history.push({ role: "user", content: `Project files:\n${await listWorkspace()}` });
    return runAgent(toolDepth + 1);
  }
  if (action.type === "read_file") {
    const path = action.path;
    history.push({ role: "user", content: `Contents of ${path}:\n${await readWorkspaceFile(path)}` });
    return runAgent(toolDepth + 1);
  }
  if (action.type === "write_file") {
    safePath(action.path);
    if (typeof action.content !== "string") throw new Error("The proposed file content was invalid.");
    showProposedEdit(action.path, action.content, "chat");
    return;
  }
  addMessage("agent", answer);
}

$("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const text = $("prompt").value.trim();
  if (!text) return;
  $("prompt").value = "";
  history.push({ role: "user", content: text });
  addMessage("user", text);
  setBusy(true);
  try {
    await runAgent();
    if (!$("proposal").hidden) return;
    setBusy(false);
  } catch (error) {
    addMessage("error", error.message || "The model request failed.");
    setStatus("Request failed", "error");
  } finally {
    busy = false;
    updateRoomControls(false);
  }
});

function renderAgentSlots() {
  renderBuiltInRoomAgents();
  const container = $("agentSlots");
  container.replaceChildren();
  for (const agent of agents) {
    const slot = document.createElement("div");
    slot.className = `agent-slot${agent.connected ? " connected" : ""}`;

    const fields = document.createElement("div");
    fields.className = "agent-slot-fields";

    const number = document.createElement("span");
    number.className = "slot-number";
    number.textContent = `SLOT ${String(agent.id).padStart(2, "0")}`;

    const name = document.createElement("input");
    name.type = "text";
    name.maxLength = 32;
    name.value = agent.name;
    name.setAttribute("aria-label", `Agent ${agent.id} name`);
    name.disabled = agent.connected || busy;
    name.addEventListener("change", () => {
      agent.name = name.value.trim() || `Agent ${agent.id}`;
      name.value = agent.name;
    });

    const persona = document.createElement("input");
    persona.type = "text";
    persona.maxLength = 140;
    persona.value = agent.persona;
    persona.placeholder = "Role or persona";
    persona.setAttribute("aria-label", `Agent ${agent.id} persona`);
    persona.disabled = agent.connected || busy;
    persona.addEventListener("change", () => {
      agent.persona = persona.value.trim() || "Helpful, thoughtful assistant";
      persona.value = agent.persona;
    });

    fields.append(number, name, persona);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = agent.connected ? "secondary" : "";
    toggle.textContent = agent.connected ? "Disconnect" : agent.connecting ? "Connecting…" : "Connect";
    toggle.disabled = busy || agent.connecting;
    toggle.setAttribute("aria-label", `${agent.connected ? "Disconnect" : "Connect"} ${agent.name}`);
    toggle.addEventListener("click", async () => {
      if (busy) return;
      agent.name = name.value.trim() || `Agent ${agent.id}`;
      agent.persona = persona.value.trim() || "Helpful, thoughtful assistant";
      if (agent.connected) {
        agent.connected = false;
        renderAgentSlots();
        setStatus(`${agent.name} disconnected`);
        return;
      }

      agent.connecting = true;
      busy = true;
      renderAgentSlots();
      updateRoomControls(true);
      setStatus(`Connecting ${agent.name}…`, "busy");
      try {
        await verifyBackendConnection();
        agent.connected = true;
        addRoomMessage("Room", `${agent.name} connected to ${backend.value === "mediapipe" ? "the local model" : backend.value === "ollama" ? "Ollama" : "llama.cpp"}.`);
        setStatus(`${agent.name} connected`);
      } catch (error) {
        addRoomMessage("Connection failed", `${agent.name}: ${error.message || "Could not connect."}`);
        setStatus(`${agent.name} could not connect`, "error");
      } finally {
        agent.connecting = false;
        busy = false;
        renderAgentSlots();
        updateRoomControls(false);
      }
    });

    slot.append(fields, toggle);
    container.append(slot);
  }
  const count = [...builtInRoomAgents, ...agents].filter((agent) => agent.connected).length;
  $("roomCount").textContent = `${count} / 12 connected`;
}

function renderBuiltInRoomAgents() {
  const container = $("builtInAgentSlots");
  container.replaceChildren();
  for (const agent of builtInRoomAgents) {
    const slot = document.createElement("div");
    slot.className = `built-in-agent${agent.connected ? " connected" : ""}`;
    const info = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = agent.name;
    const description = document.createElement("span");
    description.textContent = agent.description;
    info.append(name, description);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = agent.connected ? "secondary" : "";
    toggle.textContent = agent.connected ? "Disconnect" : agent.connecting ? "Connecting…" : "Connect";
    toggle.disabled = busy || agent.connecting;
    toggle.setAttribute("aria-label", `${agent.connected ? "Disconnect" : "Connect"} ${agent.name}`);
    toggle.addEventListener("click", async () => {
      if (busy) return;
      if (agent.connected) {
        agent.connected = false;
        renderAgentSlots();
        setStatus(`${agent.name} disconnected`);
        return;
      }

      agent.connecting = true;
      busy = true;
      renderAgentSlots();
      updateRoomControls(true);
      setStatus(`Connecting ${agent.name}…`, "busy");
      try {
        await verifyBackendConnection();
        agent.connected = true;
        addRoomMessage("Room", `${agent.name} connected to ${backend.value === "mediapipe" ? "the local model" : backend.value === "ollama" ? "Ollama" : "llama.cpp"}.`);
        setStatus(`${agent.name} connected`);
      } catch (error) {
        addRoomMessage("Connection failed", `${agent.name}: ${error.message || "Could not connect."}`);
        setStatus(`${agent.name} could not connect`, "error");
      } finally {
        agent.connecting = false;
        busy = false;
        renderAgentSlots();
        updateRoomControls(false);
      }
    });
    slot.append(info, toggle);
    container.append(slot);
  }
}

function addRoomMessage(speaker, text, isUser = false) {
  const empty = $("roomChat").querySelector(".room-empty");
  if (empty) empty.remove();
  const message = document.createElement("article");
  message.className = `room-message${isUser ? " user" : ""}`;
  const label = document.createElement("div");
  label.className = "room-speaker";
  label.textContent = speaker;
  const body = document.createElement("div");
  body.textContent = text;
  message.append(label, body);
  $("roomChat").append(message);
  $("roomChat").scrollTop = $("roomChat").scrollHeight;
}

function updateRoomControls(isBusy) {
  const awaitingApproval = Boolean(proposedEdit);
  $("send").disabled = isBusy || awaitingApproval;
  $("prompt").disabled = isBusy || awaitingApproval;
  $("roomSend").disabled = isBusy || awaitingApproval;
  $("roomPrompt").disabled = isBusy || awaitingApproval;
  $("chooseFolder").disabled = isBusy || awaitingApproval;
  $("folderInput").disabled = isBusy || awaitingApproval;
  $("backend").disabled = isBusy;
  $("endpoint").disabled = isBusy;
  $("model").disabled = isBusy;
  $("testConnection").disabled = isBusy;
  $("addLocalModels").disabled = isBusy;
  $("newAssistantChat").disabled = isBusy;
  $("assistantPrompt").disabled = isBusy;
  $("assistantSend").disabled = isBusy;
  $("attachFiles").disabled = isBusy;
  $("webSearch").disabled = isBusy;
  $("selectScanFiles").disabled = isBusy;
  $("securityFiles").disabled = isBusy;
  $("runSecurityScan").disabled = isBusy || selectedSecurityFiles.length === 0;
  $("askAssistantAboutScan").disabled = isBusy || lastScanResults.length === 0;
  $("securityAgentPrompt").disabled = isBusy;
  $("securityAgentSend").disabled = isBusy;
  $("agentSlots").querySelectorAll("button").forEach((button) => {
    button.disabled = isBusy;
  });
  $("builtInAgentSlots").querySelectorAll("button").forEach((button) => {
    button.disabled = isBusy;
  });
  $("localModelList").querySelectorAll("button").forEach((button) => {
    button.disabled = isBusy || button.textContent === "Selected";
  });
  $("assistantConversationList").querySelectorAll("button").forEach((button) => {
    button.disabled = isBusy;
  });
}

$("roomComposer").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const text = $("roomPrompt").value.trim();
  if (!text) return;
  const connected = [...builtInRoomAgents, ...agents].filter((agent) => agent.connected);
  if (connected.length === 0) {
    addRoomMessage("Room", "Connect at least one agent before sending a room message.");
    return;
  }

  $("roomPrompt").value = "";
  roomHistory.push({ role: "user", content: text });
  addRoomMessage("You", text, true);
  busy = true;
  updateRoomControls(true);
  setStatus("Agents are responding…", "busy");
  try {
    for (const agent of connected) {
      setStatus(`${agent.name} is thinking…`, "busy");
      const answer = await requestRoomAgent(agent);
      roomHistory.push({ role: "assistant", content: answer });
      addRoomMessage(agent.name, answer);
    }
    setStatus("Room ready");
  } catch (error) {
    addRoomMessage("Room error", error.message || "An agent could not respond.");
    setStatus("Room request failed", "error");
  } finally {
    busy = false;
    updateRoomControls(false);
  }
});

renderAgentSlots();

async function chooseFolder() {
  try {
    if ("showDirectoryPicker" in window) {
      directoryHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      importedFiles.clear();
      $("workspaceStatus").textContent = directoryHandle.name;
      return;
    }
    $("folderInput").click();
  } catch (error) {
    if (error.name !== "AbortError") {
      addMessage("error", `Could not open folder picker: ${error.message}`);
    }
  }
}

$("chooseFolder").addEventListener("click", chooseFolder);
$("folderInput").addEventListener("change", (event) => {
  importedFiles.clear();
  directoryHandle = null;
  for (const file of event.target.files) {
    const path = file.webkitRelativePath || file.name;
    importedFiles.set(path, file);
  }
  $("workspaceStatus").textContent = `${importedFiles.size} imported files (edits download for manual replacement)`;
});

$("discardEdit").addEventListener("click", () => {
  const edit = proposedEdit;
  proposedEdit = null;
  $("proposal").hidden = true;
  if (edit?.source === "room") {
    const message = `I proposed an edit to ${edit.path}; it was discarded without changing the file.`;
    roomHistory.push({ role: "assistant", content: message });
    addRoomMessage("General Assistant", message);
  } else {
    setStatus("Edit discarded");
  }
  updateRoomControls(false);
});

$("applyEdit").addEventListener("click", async () => {
  if (!proposedEdit) return;
  const edit = proposedEdit;
  $("applyEdit").disabled = true;
  $("discardEdit").disabled = true;
  try {
    if (edit.source === "room") assertAgentCodePath(edit.path);
    if (directoryHandle) {
      const permission = await directoryHandle.requestPermission({ mode: "readwrite" });
      if (permission !== "granted") throw new Error("Folder write permission was not granted.");
      const parts = safePath(edit.path);
      const parent = await getDirectory(parts.slice(0, -1), true);
      const handle = await parent.getFileHandle(parts.at(-1), { create: true });
      const writable = await handle.createWritable();
      await writable.write(edit.content);
      await writable.close();
      if (edit.source === "room") {
        const message = `Approved change saved to ${edit.path}.`;
        roomHistory.push({ role: "assistant", content: message });
        addRoomMessage("General Assistant", message);
      } else {
        addMessage("agent", `Saved ${edit.path}.`);
      }
    } else {
      const blob = new Blob([edit.content], { type: "text/plain;charset=utf-8" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = edit.path.split("/").at(-1);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      if (edit.source === "room") {
        const message = `Approved change downloaded as ${link.download}. Replace ${edit.path} in your project folder.`;
        roomHistory.push({ role: "assistant", content: message });
        addRoomMessage("General Assistant", message);
      } else {
        addMessage("agent", `Downloaded ${link.download}. Replace ${edit.path} in your project folder.`);
      }
    }
    proposedEdit = null;
    $("proposal").hidden = true;
    setStatus("Change applied");
  } catch (error) {
    if (edit.source === "room") addRoomMessage("Room error", error.message || "Could not apply the proposed edit.");
    else addMessage("error", error.message || "Could not apply the proposed edit.");
    setStatus("Could not save", "error");
  } finally {
    $("applyEdit").disabled = false;
    $("discardEdit").disabled = false;
    updateRoomControls(false);
  }
});

function getOutputFilename() {
  const base = $("outputName").value.trim()
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  const extension = $("outputExtension").value.trim().replace(/^\.+/, "");
  if (!base) throw new Error("Enter a valid file name.");
  if (!extension || extension.length > 32 || /[\u0000-\u0020<>:"/\\|?*]/.test(extension) || extension.endsWith(".")) {
    throw new Error("Enter a valid extension without spaces or path characters.");
  }
  return {
    filename: base.toLowerCase().endsWith(`.${extension.toLowerCase()}`) ? base : `${base}.${extension}`,
    extension,
  };
}

$("instructorForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const prompt = $("instructorPrompt").value.trim();
  if (!prompt) return;
  let output;
  try {
    output = getOutputFilename();
  } catch (error) {
    setStatus(error.message, "error");
    return;
  }

  busy = true;
  updateRoomControls(true);
  $("generateFile").disabled = true;
  setStatus("Generating file…", "busy");
  try {
    const content = await requestInstructorModel(output, prompt);
    if (!content.trim()) throw new Error("The model returned an empty file.");
    $("outputContent").value = content;
    $("outputLabel").textContent = output.filename;
    $("instructorOutput").hidden = false;
    setStatus("File ready to review");
  } catch (error) {
    setStatus(error.message || "Could not generate the file.", "error");
  } finally {
    busy = false;
    $("generateFile").disabled = false;
    updateRoomControls(false);
  }
});

$("downloadFile").addEventListener("click", () => {
  let output;
  try {
    output = getOutputFilename();
  } catch (error) {
    setStatus(error.message, "error");
    return;
  }
  const blob = new Blob([$("outputContent").value], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = output.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Downloaded ${output.filename}`);
});

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
