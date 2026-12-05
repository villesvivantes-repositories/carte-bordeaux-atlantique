import type { Writable } from 'node:stream';

/**
 * Minimal, standards-compliant POSIX ustar TAR writer & streaming parser (zero npm dependencies).
 * Produces standard .tar archives that open natively in macOS Finder, Linux tar, Windows, and GitHub Actions.
 */
export function createTarHeader(entryName: string, sizeBytes: number): Buffer {
  const header = Buffer.alloc(512, 0);
  const safeName = entryName.replace(/^\/+/, '');
  const nameBytes = Buffer.from(safeName, 'utf8');

  let nameField = safeName;
  let prefixField = '';
  if (nameBytes.length > 100) {
    const slashIdx = safeName.lastIndexOf('/');
    if (slashIdx > 0 && safeName.length - slashIdx - 1 <= 100 && slashIdx <= 155) {
      prefixField = safeName.slice(0, slashIdx);
      nameField = safeName.slice(slashIdx + 1);
    } else {
      nameField = safeName.slice(0, 100);
    }
  }

  header.write(nameField, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(sizeBytes.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  const mtimeSec = Math.floor(Date.now() / 1000);
  header.write(mtimeSec.toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156); // checksum placeholder (spaces)
  header.write('0', 156, 1, 'ascii'); // regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefixField) {
    header.write(prefixField, 345, 155, 'utf8');
  }

  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

export async function writeTarEntry(
  stream: Writable,
  entryName: string,
  content: Buffer,
): Promise<void> {
  const header = createTarHeader(entryName, content.length);
  const padLen = (512 - (content.length % 512)) % 512;
  const pad = padLen > 0 ? Buffer.alloc(padLen, 0) : null;

  const writeChunk = (buf: Buffer) =>
    new Promise<void>((resolve, reject) => {
      if (stream.write(buf)) {
        resolve();
      } else {
        stream.once('drain', resolve);
        stream.once('error', reject);
      }
    });

  await writeChunk(header);
  if (content.length > 0) {
    await writeChunk(content);
  }
  if (pad) {
    await writeChunk(pad);
  }
}

export async function finishTarStream(stream: Writable): Promise<void> {
  const eof = Buffer.alloc(1024, 0);
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject);
    stream.end(eof, () => resolve());
  });
}

export interface ParsedTarEntry {
  name: string;
  content: Buffer;
}

export function parseTarBuffer(buf: Buffer): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = [];
  let offset = 0;

  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal || '0', 8);
    const typeFlag = String.fromCharCode(header[156]);

    offset += 512;
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
      break;
    }

    if (typeFlag === '0' || typeFlag === '\0') {
      entries.push({
        name: fullName.replace(/^\.?\//, ''),
        content: buf.subarray(offset, offset + size),
      });
    }

    const padded = Math.ceil(size / 512) * 512;
    offset += padded;
  }

  return entries;
}
