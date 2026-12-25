package dev.localagent

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import com.google.mediapipe.tasks.genai.llminference.LlmInference
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private val worker = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val history = mutableListOf<ChatMessage>()
    private var projectTree: Uri? = null
    private var ggufModelFile: File? = null
    private var taskModelFile: File? = null
    private var localModelHandle = 0L
    private var mediaPipeInference: LlmInference? = null
    private var proposedEdit: FileEdit? = null

    private lateinit var backendSpinner: Spinner
    private lateinit var endpointInput: EditText
    private lateinit var modelInput: EditText
    private lateinit var projectStatus: TextView
    private lateinit var chatLog: TextView
    private lateinit var chatScroll: ScrollView
    private lateinit var promptInput: EditText
    private lateinit var sendButton: Button
    private lateinit var applyButton: Button
    private lateinit var statusLabel: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ggufModelFile = File(filesDir, "models/selected-model.gguf").takeIf { it.isFile }
        taskModelFile = File(filesDir, "models/selected-model.task").takeIf { it.isFile }
        buildScreen()
    }

    private fun buildScreen() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(12))
            setBackgroundColor(Color.rgb(247, 248, 250))
        }

        root.addView(TextView(this).apply {
            text = "Local Agent"
            textSize = 24f
            setTextColor(Color.rgb(25, 38, 55))
            setPadding(0, 0, 0, dp(8))
        })

        backendSpinner = Spinner(this).apply {
            adapter = ArrayAdapter(
                this@MainActivity,
                android.R.layout.simple_spinner_dropdown_item,
                listOf(
                    "Ollama on network",
                    "On-device GGUF (llama.cpp)",
                    "On-device MediaPipe (.task)"
                )
            )
        }
        root.addView(backendSpinner, matchWidth())

        endpointInput = editField("Ollama URL (e.g. http://192.168.1.20:11434)").apply {
            setText("http://10.0.2.2:11434")
        }
        root.addView(endpointInput, matchWidth())

        modelInput = editField("Model name (e.g. qwen2.5-coder:7b)")
        modelInput.setText("qwen2.5-coder:7b")
        root.addView(modelInput, matchWidth())

        val setupButtons = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        setupButtons.addView(button("Choose local model") { chooseModel() }, weightedWidth())
        setupButtons.addView(button("Choose project") { chooseProject() }, weightedWidth())
        root.addView(setupButtons, matchWidth())

        projectStatus = TextView(this).apply {
            text = "No project folder selected. File edits require your approval."
            textSize = 12f
            setTextColor(Color.DKGRAY)
            setPadding(0, dp(4), 0, dp(6))
        }
        root.addView(projectStatus, matchWidth())

        chatLog = TextView(this).apply {
            textSize = 15f
            setTextColor(Color.rgb(30, 39, 50))
            setPadding(dp(10), dp(10), dp(10), dp(10))
            text = "Chat with a local model. Select a project folder to let the agent inspect files and propose edits."
        }
        chatScroll = ScrollView(this).apply {
            isFillViewport = true
            addView(chatLog)
        }
        root.addView(chatScroll, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        ))

        statusLabel = TextView(this).apply {
            textSize = 12f
            setTextColor(Color.GRAY)
            setPadding(0, dp(4), 0, dp(4))
        }
        root.addView(statusLabel, matchWidth())

        applyButton = button("Apply proposed file change") { applyProposedEdit() }.apply {
            visibility = View.GONE
        }
        root.addView(applyButton, matchWidth())

        val composeRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        promptInput = EditText(this).apply {
            hint = "Ask or describe a coding task"
            minLines = 1
            maxLines = 4
            textSize = 15f
        }
        composeRow.addView(promptInput, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        sendButton = button("Send") { sendPrompt() }
        composeRow.addView(sendButton)
        root.addView(composeRow, matchWidth())
        setContentView(root)
    }

    private fun sendPrompt() {
        val prompt = promptInput.text.toString().trim()
        if (prompt.isEmpty()) return
        promptInput.setText("")
        appendChat("You", prompt)
        history.add(ChatMessage("user", prompt))
        setBusy(true, "Thinking…")
        worker.execute {
            try {
                respondWithAgent(maxToolSteps = 0)
            } catch (error: Exception) {
                history.removeLastOrNull()
                showError(error.message ?: "The model request failed.")
            }
        }
    }

    private fun respondWithAgent(maxToolSteps: Int) {
        val answer = when (backendSpinner.selectedItemPosition) {
            0 -> requestOllama()
            else -> requestOnDevice()
        }
        history.add(ChatMessage("assistant", answer))

        val action = parseAction(answer)
        when (action?.optString("type")) {
            "list_files" -> {
                if (maxToolSteps >= 3) {
                    finishAnswer("Tool limit reached. Ask for the next step.")
                    return
                }
                val listing = listProjectFiles()
                history.add(ChatMessage("user", "Project files:\n$listing"))
                worker.execute { respondWithAgent(maxToolSteps + 1) }
            }
            "read_file" -> {
                if (maxToolSteps >= 3) {
                    finishAnswer("Tool limit reached. Ask for the next step.")
                    return
                }
                val path = action.optString("path")
                val contents = readProjectFile(path)
                history.add(ChatMessage("user", "Contents of $path:\n$contents"))
                worker.execute { respondWithAgent(maxToolSteps + 1) }
            }
            "write_file" -> {
                val path = action.optString("path")
                val content = action.optString("content")
                validateProjectPath(path)
                proposedEdit = FileEdit(path, content)
                mainHandler.post {
                    appendChat("Agent", "Proposed change: $path\n\n$content")
                    applyButton.visibility = View.VISIBLE
                    setBusy(false, "Review the proposed change, then apply it.")
                }
            }
            else -> finishAnswer(answer)
        }
    }

    private fun requestOllama(): String {
        val endpoint = endpointInput.text.toString().trim().trimEnd('/')
        val model = modelInput.text.toString().trim()
        require(endpoint.startsWith("http://") || endpoint.startsWith("https://")) {
            "Enter a valid Ollama URL."
        }
        require(model.isNotEmpty()) { "Enter an Ollama model name." }

        val messages = JSONArray()
        messages.put(JSONObject().put("role", "system").put("content", systemPrompt))
        history.forEach { messages.put(JSONObject().put("role", it.role).put("content", it.content)) }
        val payload = JSONObject()
            .put("model", model)
            .put("stream", false)
            .put("messages", messages)

        val connection = URL("$endpoint/api/chat").openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.connectTimeout = 15_000
        connection.readTimeout = 180_000
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        try {
            connection.outputStream.bufferedWriter().use { it.write(payload.toString()) }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (status !in 200..299) {
                throw IllegalStateException("Ollama returned HTTP $status: ${body.take(500)}")
            }
            return JSONObject(body).getJSONObject("message").getString("content")
        } finally {
            connection.disconnect()
        }
    }

    private fun requestOnDevice(): String = when (backendSpinner.selectedItemPosition) {
        1 -> requestOnDeviceGguf()
        2 -> requestOnDeviceMediaPipe()
        else -> throw IllegalStateException("Select an on-device model backend.")
    }

    private fun requestOnDeviceGguf(): String {
        val modelFile = ggufModelFile ?: throw IllegalStateException("Choose a .gguf model first.")
        if (localModelHandle == 0L) {
            localModelHandle = NativeLlama.loadModel(modelFile.absolutePath)
        }
        return NativeLlama.generate(localModelHandle, buildModelPrompt(), 512)
    }

    private fun requestOnDeviceMediaPipe(): String {
        val modelFile = taskModelFile ?: throw IllegalStateException("Choose a MediaPipe .task model first.")
        val engine = mediaPipeInference ?: LlmInference.createFromOptions(
            this,
            LlmInference.LlmInferenceOptions.builder()
                .setModelPath(modelFile.absolutePath)
                .setMaxTokens(512)
                .build()
        ).also { mediaPipeInference = it }
        return engine.generateResponse(buildModelPrompt())
    }

    private fun buildModelPrompt(): String =
        buildString {
            appendLine(systemPrompt)
            history.takeLast(16).forEach { message ->
                appendLine()
                appendLine(if (message.role == "assistant") "Assistant:" else "User:")
                appendLine(message.content)
            }
            appendLine()
            append("Assistant:")
        }.takeLast(18_000)

    private fun parseAction(output: String): JSONObject? {
        val candidate = output.trim()
            .removePrefix("```json").removePrefix("```")
            .removeSuffix("```").trim()
        if (!candidate.startsWith("{")) return null
        return try {
            JSONObject(candidate).takeIf { it.has("type") }
        } catch (_: Exception) {
            null
        }
    }

    private fun listProjectFiles(): String {
        val tree = projectTree ?: throw IllegalStateException("Choose a project folder first.")
        val lines = mutableListOf<String>()
        val skipped = setOf(".git", "node_modules", "build", ".gradle")

        fun visit(parent: Uri, prefix: String, depth: Int) {
            if (depth > 6 || lines.size >= 200) return
            for ((name, uri, isDirectory) in childrenOf(parent)) {
                if (name in skipped || name.startsWith(".")) continue
                val path = if (prefix.isEmpty()) name else "$prefix/$name"
                lines.add(if (isDirectory) "$path/" else path)
                if (isDirectory) visit(uri, path, depth + 1)
                if (lines.size >= 200) break
            }
        }
        visit(rootDocument(tree), "", 0)
        return lines.joinToString("\n").ifEmpty { "(The selected folder is empty.)" }
    }

    private fun readProjectFile(path: String): String {
        val uri = findProjectDocument(path) ?: throw IllegalArgumentException("File not found: $path")
        val mime = contentResolver.getType(uri).orEmpty()
        require(!mime.startsWith("image/") && !mime.startsWith("video/")) {
            "The agent can read text files only."
        }
        val content = contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
            ?: throw IllegalStateException("Could not read $path.")
        return content.take(24_000)
    }

    private fun applyProposedEdit() {
        val edit = proposedEdit ?: return
        setBusy(true, "Writing ${edit.path}…")
        applyButton.visibility = View.GONE
        worker.execute {
            try {
                writeProjectFile(edit.path, edit.content)
                proposedEdit = null
                mainHandler.post {
                    appendChat("Agent", "Updated ${edit.path}.")
                    setBusy(false, "Change saved.")
                }
            } catch (error: Exception) {
                mainHandler.post {
                    applyButton.visibility = View.VISIBLE
                    setBusy(false, error.message ?: "Could not write the file.")
                }
            }
        }
    }

    private fun writeProjectFile(path: String, content: String) {
        validateProjectPath(path)
        val tree = projectTree ?: throw IllegalStateException("Choose a project folder first.")
        val parts = path.split('/')
        var parent = rootDocument(tree)
        for (part in parts.dropLast(1)) {
            val found = childrenOf(parent).firstOrNull { it.first == part && it.third }?.second
            parent = found ?: DocumentsContract.createDocument(
                contentResolver, parent, DocumentsContract.Document.MIME_TYPE_DIR, part
            ) ?: throw IllegalStateException("Could not create folder $part.")
        }
        val filename = parts.last()
        val file = childrenOf(parent).firstOrNull { it.first == filename && !it.third }?.second
            ?: DocumentsContract.createDocument(contentResolver, parent, mimeFor(filename), filename)
            ?: throw IllegalStateException("Could not create $filename.")
        contentResolver.openOutputStream(file, "wt")?.bufferedWriter()?.use { it.write(content) }
            ?: throw IllegalStateException("Could not open $path for writing.")
    }

    private fun findProjectDocument(path: String): Uri? {
        validateProjectPath(path)
        var parent = rootDocument(projectTree ?: throw IllegalStateException("Choose a project folder first."))
        for ((index, part) in path.split('/').withIndex()) {
            val found = childrenOf(parent).firstOrNull { it.first == part } ?: return null
            if (index < path.split('/').lastIndex && !found.third) return null
            parent = found.second
        }
        return parent
    }

    private fun childrenOf(parent: Uri): List<Triple<String, Uri, Boolean>> {
        val tree = projectTree ?: throw IllegalStateException("Choose a project folder first.")
        val parentId = DocumentsContract.getDocumentId(parent)
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
        val result = mutableListOf<Triple<String, Uri, Boolean>>()
        contentResolver.query(
            childrenUri,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE
            ),
            null,
            null,
            null
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                val name = cursor.getString(1) ?: continue
                val mime = cursor.getString(2)
                result.add(
                    Triple(
                        name,
                        DocumentsContract.buildDocumentUriUsingTree(tree, id),
                        mime == DocumentsContract.Document.MIME_TYPE_DIR
                    )
                )
            }
        }
        return result
    }

    private fun rootDocument(tree: Uri): Uri =
        DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))

    private fun validateProjectPath(path: String) {
        require(projectTree != null) { "Choose a project folder first." }
        require(path.isNotBlank() && !path.startsWith("/") && '\\' !in path) { "Invalid project path." }
        require(path.split('/').all { it.isNotBlank() && it != "." && it != ".." }) {
            "Path must stay inside the selected project folder."
        }
    }

    private fun chooseProject() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        startActivityForResult(intent, REQUEST_PROJECT)
    }

    private fun chooseModel() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/octet-stream"
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivityForResult(intent, REQUEST_MODEL)
    }

    @Deprecated("Kept for compatibility with the minSdk target.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        when (requestCode) {
            REQUEST_PROJECT -> {
                projectTree = uri
                val flags = data.flags and
                    (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                contentResolver.takePersistableUriPermission(uri, flags)
                projectStatus.text = "Project folder connected. File writes always require your approval."
            }
            REQUEST_MODEL -> copyModelToApp(uri)
        }
    }

    private fun copyModelToApp(uri: Uri) {
        val sourceName = queryDisplayName(uri)
        val extension = sourceName.substringAfterLast('.', "").lowercase()
        if (extension !in setOf("gguf", "task")) {
            setBusy(false, "Select a .gguf or MediaPipe .task model file.")
            return
        }
        val formatName = if (extension == "gguf") "GGUF" else "MediaPipe"
        setBusy(true, "Copying $formatName model into app storage…")
        worker.execute {
            try {
                val directory = File(filesDir, "models").apply { mkdirs() }
                val temporary = File(directory, "selected-model.$extension.part")
                val target = File(directory, "selected-model.$extension")
                contentResolver.openInputStream(uri)?.use { input ->
                    temporary.outputStream().use { output -> input.copyTo(output) }
                } ?: throw IllegalStateException("Could not open the selected model.")
                if (target.exists() && !target.delete()) {
                    temporary.delete()
                    throw IllegalStateException("Could not replace the previously selected model.")
                }
                if (!temporary.renameTo(target)) {
                    temporary.delete()
                    throw IllegalStateException("Could not save the selected $formatName model.")
                }
                if (extension == "gguf") {
                    if (localModelHandle != 0L) {
                        NativeLlama.closeModel(localModelHandle)
                        localModelHandle = 0L
                    }
                    ggufModelFile = target
                } else {
                    mediaPipeInference?.close()
                    mediaPipeInference = null
                    taskModelFile = target
                }
                mainHandler.post {
                    setBusy(false, "$formatName model ready (${target.length() / 1_000_000} MB).")
                }
            } catch (error: Exception) {
                File(filesDir, "models/selected-model.$extension.part").delete()
                mainHandler.post { setBusy(false, error.message ?: "Could not copy the model.") }
            }
        }
    }

    private fun queryDisplayName(uri: Uri): String {
        contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { cursor ->
                if (cursor.moveToFirst()) return cursor.getString(0).orEmpty()
            }
        return uri.lastPathSegment.orEmpty()
    }

    private fun finishAnswer(answer: String) {
        mainHandler.post {
            appendChat("Agent", answer)
            setBusy(false, "")
        }
    }

    private fun showError(message: String) {
        mainHandler.post {
            appendChat("Error", message)
            setBusy(false, "")
        }
    }

    private fun appendChat(speaker: String, text: String) {
        chatLog.append("\n\n$speaker\n$text")
        chatScroll.post { chatScroll.fullScroll(View.FOCUS_DOWN) }
    }

    private fun setBusy(busy: Boolean, status: String) {
        mainHandler.post {
            sendButton.isEnabled = !busy
            statusLabel.text = status
        }
    }

    private fun mimeFor(filename: String): String = when (filename.substringAfterLast('.', "").lowercase()) {
        "kt", "java", "js", "ts", "json", "xml", "html", "css", "md", "txt", "py", "gradle", "yaml", "yml" ->
            "text/plain"
        else -> "application/octet-stream"
    }

    private fun editField(hintText: String) = EditText(this).apply {
        hint = hintText
        setSingleLine(true)
        textSize = 14f
        setPadding(dp(10), dp(6), dp(10), dp(6))
    }

    private fun button(label: String, action: () -> Unit) =
        Button(this).apply { text = label; setOnClickListener { action() } }

    private fun matchWidth() =
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)

    private fun weightedWidth() =
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    override fun onDestroy() {
        if (localModelHandle != 0L) NativeLlama.closeModel(localModelHandle)
        mediaPipeInference?.close()
        worker.shutdownNow()
        super.onDestroy()
    }

    private data class ChatMessage(val role: String, val content: String)
    private data class FileEdit(val path: String, val content: String)

    private val systemPrompt = """
        You are a helpful private coding and chat agent running on the user's chosen local model.
        For ordinary chat, answer naturally. You may use the project tools by returning exactly one JSON object:
        {"type":"list_files"}
        {"type":"read_file","path":"relative/path"}
        {"type":"write_file","path":"relative/path","content":"complete file contents"}
        Use relative paths only. Never request secrets or modify files outside the selected project.
        For a write_file action, provide the complete replacement contents. The user must approve every write.
        Do not claim a file was changed until the user applies the proposal.
    """.trimIndent()

    companion object {
        private const val REQUEST_PROJECT = 100
        private const val REQUEST_MODEL = 101
    }
}

private object NativeLlama {
    init {
        System.loadLibrary("localagent_llama")
    }

    external fun loadModel(path: String): Long
    external fun generate(handle: Long, prompt: String, maxTokens: Int): String
    external fun closeModel(handle: Long)
}
