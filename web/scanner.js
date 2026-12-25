const MAX_FILE_BYTES = 25 * 1024 * 1024;
const EICAR_TEST_SIGNATURE = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const EXECUTABLE_EXTENSIONS = new Set([
  "exe", "dll", "sys", "scr", "com", "msi", "apk", "dex", "jar", "so",
  "bat", "cmd", "ps1", "vbs", "js", "sh",
]);
const TEXT_INDICATORS = [
  ["Encoded PowerShell command", /powershell(?:\.exe)?\s+.{0,80}-(?:enc|encodedcommand)\b/i],
  ["PowerShell download or dynamic execution", /(?:downloadstring|downloadfile|invoke-expression|\biex\s*\()/i],
  ["Shell command piped to interpreter", /(?:curl|wget)\b.{0,160}\|\s*(?:sh|bash)\b/i],
  ["Base64-to-code evaluation pattern", /(?:eval|exec)\s*\(\s*(?:atob|base64_decode|frombase64string)\s*\(/i],
  ["Windows proxy execution utility", /\b(?:mshta|rundll32|regsvr32|certutil)\.exe\b/i],
];

function identifyFile(bytes) {
  const startsWith = (...values) => values.every((value, index) => bytes[index] === value);
  if (startsWith(0x4d, 0x5a)) return { kind: "Windows executable", extensions: ["exe", "dll", "sys", "scr", "com"] };
  if (startsWith(0x7f, 0x45, 0x4c, 0x46)) return { kind: "ELF executable", extensions: ["elf", "so", "bin"] };
  if (startsWith(0x25, 0x50, 0x44, 0x46)) return { kind: "PDF document", extensions: ["pdf"] };
  if (startsWith(0x89, 0x50, 0x4e, 0x47)) return { kind: "PNG image", extensions: ["png"] };
  if (startsWith(0xff, 0xd8, 0xff)) return { kind: "JPEG image", extensions: ["jpg", "jpeg"] };
  if (startsWith(0x50, 0x4b, 0x03, 0x04)) {
    return { kind: "ZIP-based file", extensions: ["zip", "apk", "jar", "docx", "xlsx", "pptx", "odt", "ods", "odp"] };
  }
  if (startsWith(0x64, 0x65, 0x78, 0x0a)) return { kind: "Android DEX file", extensions: ["dex"] };
  if (startsWith(0x23, 0x21)) return { kind: "Script", extensions: ["sh", "py", "rb", "pl"] };
  return null;
}

export async function scanFiles(files) {
  const selected = Array.from(files);
  if (selected.length > 20) throw new Error("Select no more than 20 files per scan.");
  const results = [];
  for (const file of selected) results.push(await scanFile(file));
  return results;
}

async function scanFile(file) {
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const result = {
    name: file.name,
    size: file.size,
    status: "No known indicators",
    fileType: "Unknown",
    sha256: null,
    findings: [],
    partial: false,
  };

  if (file.size > MAX_FILE_BYTES) {
    result.status = "Partial scan";
    result.partial = true;
    result.findings.push("File exceeds the 25 MB local scan limit; contents and hash were not checked.");
    return result;
  }

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const detected = identifyFile(bytes);
  if (detected) {
    result.fileType = detected.kind;
    if (extension && !detected.extensions.includes(extension)) {
      result.findings.push(`File header looks like ${detected.kind}, but the extension is .${extension}.`);
    }
  }

  const digest = await crypto.subtle.digest("SHA-256", buffer);
  result.sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");

  const text = new TextDecoder("windows-1252").decode(bytes);
  if (text.includes(EICAR_TEST_SIGNATURE)) {
    result.status = "Test signature found";
    result.findings.push("EICAR antivirus test signature found. This is a harmless test string, not malware.");
  }

  for (const [description, pattern] of TEXT_INDICATORS) {
    if (pattern.test(text)) result.findings.push(`Suspicious text pattern: ${description}.`);
  }

  if (EXECUTABLE_EXTENSIONS.has(extension)) {
    result.findings.push(`.${extension} can contain executable code; that file type alone does not mean it is malicious.`);
  }

  if (result.status !== "Test signature found" && result.findings.length > 0) {
    result.status = "Review recommended";
  }
  return result;
}

export function formatScanReport(results) {
  return results.map((result) => [
    `${result.name}: ${result.status}`,
    `Type: ${result.fileType}; size: ${result.size} bytes`,
    result.sha256 ? `SHA-256: ${result.sha256}` : "SHA-256: not calculated",
    ...(result.findings.length ? result.findings.map((finding) => `- ${finding}`) : ["- No configured indicator matched. This does not prove the file is safe."]),
  ].join("\n")).join("\n\n");
}
