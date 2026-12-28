import { createInterface } from "node:readline/promises"

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString("utf8")
}

export async function promptLine(label: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  })
  try {
    return (await rl.question(label)).trim()
  } finally {
    rl.close()
  }
}

export async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return (await readStdin()).replace(/\r?\n$/, "")
  }
  process.stderr.write(label)
  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    stdin.setRawMode(true)
    stdin.resume()
    let value = ""
    const cleanup = () => {
      stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      stdin.removeListener("data", onData)
    }
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8")
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup()
          process.stderr.write("\n")
          reject(new Error("Cancelled"))
          return
        }
        if (ch === "\r" || ch === "\n") {
          cleanup()
          process.stderr.write("\n")
          resolve(value)
          return
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1)
        } else {
          value += ch
        }
      }
    }
    stdin.on("data", onData)
  })
}
