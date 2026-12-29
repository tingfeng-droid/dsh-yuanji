// 文件会话源（P1 独立运行 / P2 兜底）：直接读 ~/.dsh/sessions 下的 v4 日志。
// 解析法：多帧 zstd 按魔数 28 B5 2F FD 切分逐帧解压；坏帧跳过并如实计数。只读，绝不写会话文件。
// M2 增量枚举：list() 先用 size/mtimeMs 生成 statKey，仅首次见到或 stat 变化才读文件算内容 sha256；
// 支持传入 opts.known（Map/对象，值含 stat_key/statKey 与 fingerprint）跨进程重启命中同 stat 直接复用哈希。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import crypto from 'node:crypto';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const LOG_NAME = 'session.v4.jsonl.zstd';

export function decodeZstdFrames(buf) {
  const starts = [];
  let i = 0;
  while (true) {
    const idx = buf.indexOf(MAGIC, i);
    if (idx < 0) break;
    starts.push(idx);
    i = idx + 4;
  }
  let out = '';
  let ok = 0;
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    const e = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      const dec = zlib.zstdDecompressSync(buf.subarray(s, e));
      // 实测未写完的截断尾帧在 Node zstdDecompressSync 下返回 0 字节而不抛错：须显式判空避免误判为完整帧
      if (dec.length === 0) continue;
      out += dec.toString('utf8');
      ok++;
    } catch {
      // 单帧坏了（含 live 会话未写完的尾帧）跳过，不影响其它帧
    }
  }
  return { text: out, frames: starts.length, ok };
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export class FileSessionSource {
  constructor(root = path.join(os.homedir(), '.dsh', 'sessions')) {
    this.root = root;
    this._hashCache = new Map(); // file -> { size, mtimeMs, hash }
    this._readStats = { hashedFiles: 0 };
  }

  stat(file) {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  }

  /** 枚举全部会话日志，返回轻量条目（默认不解压，stat 未变不重算哈希）。 */
  async list(opts = {}) {
    const known = opts.known;
    const knownRow = (id) => {
      if (!known) return null;
      if (typeof known.get === 'function') return known.get(id) ?? null;
      return known[id] ?? null;
    };
    const entries = [];
    if (!fs.existsSync(this.root)) return entries;
    for (const ws of fs.readdirSync(this.root)) {
      const wp = path.join(this.root, ws);
      let st;
      try { st = fs.statSync(wp); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const sess of fs.readdirSync(wp)) {
        const file = path.join(wp, sess, LOG_NAME);
        let fst;
        try { fst = fs.statSync(file); } catch { continue; }
        if (!fst.isFile()) continue;
        const size = fst.size;
        const mtimeMs = Math.floor(fst.mtimeMs);
        const statKey = `${size}:${mtimeMs}`;
        const kr = knownRow(sess);
        const kStat = kr?.statKey ?? kr?.stat_key;
        let hash = null;
        if (kr && kStat === statKey && kr.fingerprint) {
          hash = kr.fingerprint;
        } else {
          const c = this._hashCache.get(file);
          if (c && c.size === size && c.mtimeMs === mtimeMs) {
            hash = c.hash;
          } else {
            try {
              hash = sha256Hex(fs.readFileSync(file));
            } catch { continue; }
            this._hashCache.set(file, { size, mtimeMs, hash });
            this._readStats.hashedFiles++;
          }
        }
        entries.push({
          dirId: sess,
          wsKey: ws,
          file,
          size,
          mtimeMs,
          statKey,
          contentHash: hash,
          fingerprint: hash, // 纯内容 sha256：纯 touch mtime 时内容指纹不变
        });
      }
    }
    return entries;
  }

  /** 读一个会话：头、最新标题、事件流。格式版本不符显式报错，不静默误解析。 */
  async read(entry) {
    const raw = fs.readFileSync(entry.file);
    const hash = sha256Hex(raw);
    this._hashCache.set(entry.file, { size: raw.length, mtimeMs: fs.statSync(entry.file).mtimeMs | 0, hash });
    const { text, frames, ok } = decodeZstdFrames(raw);
    const events = [];
    let header = null;
    let title = '';
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'session') {
        header = ev;
        continue;
      }
      if (ev.type === 'session/title' || ev.type === 'title') {
        const t = ev.data?.title ?? ev.title;
        if (typeof t === 'string' && t) title = t; // 取最新
        continue;
      }
      events.push(ev);
    }
    if (!header) throw new Error(`no session header: ${entry.file}`);
    if (header.version !== 4) throw new Error(`unsupported session format v${header.version}: ${entry.file}`);
    return {
      header,
      title,
      events,
      partial: ok < frames, // 有坏帧/未写完尾帧 ⇒ 如实标注
      frames,
      okFrames: ok,
      contentHash: hash,
      fingerprint: hash,
    };
  }
}
