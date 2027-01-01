/**
 * Generic PS1 Mode2/2352 disc reader + ISO9660 PVD + SYSTEM.CNF + dynamic EXE path table.
 */
import { findBytes, viewOf } from '../../../core/js/binary_cursor.js';

export class Mode2DiscReader {
  constructor(file, discCfg = {}) {
    this.file = file;
    this.sectorRaw = discCfg.sector_raw_bytes ?? 2352;
    this.userOffset = discCfg.mode2_form1_user_offset ?? 24;
    this.userSize = discCfg.mode2_form1_user_bytes ?? 2048;
    this.subhdrOffset = discCfg.mode2_subheader_offset ?? 16;
    this.form2Stride = discCfg.mode2_form2_stride_bytes ?? 2336;
    this.isoFiles = new Map();
    this.exeName = null;
    this.region = 'UNKNOWN';
    this.volumeId = null;
  }

  async readRawSectors(startLba, count) {
    const start = startLba * this.sectorRaw;
    const end = start + count * this.sectorRaw;
    if (end > this.file.size) {
      throw new Error(`Sector read out of range: LBA ${startLba}..${startLba + count}`);
    }
    return new Uint8Array(await this.file.slice(start, end).arrayBuffer());
  }

  async readUserData(startLba, byteSize) {
    const nSec = Math.ceil(byteSize / this.userSize);
    const raw = await this.readRawSectors(startLba, nSec);
    const out = new Uint8Array(byteSize);
    let written = 0;
    for (let i = 0; i < nSec; i++) {
      const srcOff = i * this.sectorRaw + this.userOffset;
      const take = Math.min(this.userSize, byteSize - written);
      out.set(raw.subarray(srcOff, srcOff + take), written);
      written += take;
    }
    return out;
  }

  async mountIso({ recursive = false } = {}) {
    const pvd = await this.readUserData(16, 2048);
    if (String.fromCharCode(...pvd.subarray(1, 6)) !== 'CD001') {
      throw new Error('Invalid Mode2/2352 ISO9660 disc image (CD001 PVD missing at LBA 16).');
    }
    this.volumeId = new TextDecoder('ascii').decode(pvd.subarray(40, 72)).replace(/\0/g, '').trim();
    const dvPvd = viewOf(pvd);
    const rootLba = dvPvd.getUint32(156 + 2, true);
    const rootSz = dvPvd.getUint32(156 + 10, true);
    const pending = [{ lba: rootLba, size: rootSz, prefix: '' }];
    const visited = new Set();
    while (pending.length) {
      const batch = [];
      while (pending.length) {
        const next = pending.shift();
        const visitKey = `${next.lba}:${next.size}`;
        if (visited.has(visitKey)) continue;
        visited.add(visitKey);
        batch.push(next);
      }
      if (!batch.length) break;
      const dirsData = await Promise.all(
        batch.map(async (item) => ({
          prefix: item.prefix,
          rdir: await this.readUserData(item.lba, item.size),
        })),
      );
      for (const { prefix, rdir } of dirsData) {
        const dvDir = viewOf(rdir);
        let pos = 0;
        while (pos < rdir.length) {
          const rlen = rdir[pos];
          if (rlen === 0) {
            const next = (Math.floor(pos / this.userSize) + 1) * this.userSize;
            if (next >= rdir.length) break;
            pos = next;
            continue;
          }
          const lba = dvDir.getUint32(pos + 2, true);
          const sz = dvDir.getUint32(pos + 10, true);
          const flags = rdir[pos + 25];
          const flen = rdir[pos + 32];
          const clean = String.fromCharCode(...rdir.subarray(pos + 33, pos + 33 + flen)).split(';')[0].toUpperCase();
          pos += rlen;
          if (!clean || clean === '\x00' || clean === '\x01') continue;
          const fullPath = prefix ? `${prefix}/${clean}` : clean;
          if (recursive && (flags & 2)) {
            pending.push({ lba, size: sz, prefix: fullPath });
          } else {
            this.isoFiles.set(fullPath, { lba, size: sz });
          }
        }
      }
    }

    if (this.isoFiles.has('SYSTEM.CNF')) {
      const ci = this.isoFiles.get('SYSTEM.CNF');
      const txt = new TextDecoder('ascii').decode(await this.readUserData(ci.lba, ci.size));
      const m = txt.match(/BOOT\s*=\s*cdrom:\\?([^;\r\n]+)/i);
      if (m) this.exeName = m[1].trim().toUpperCase();
    }
    if (!this.exeName || !this.isoFiles.has(this.exeName)) {
      for (const k of this.isoFiles.keys()) {
        if (/^(SLUS|SLES|SCUS|SCES|SLPS|SCPS)_/.test(k)) { this.exeName = k; break; }
      }
    }
    return this.isoFiles;
  }

  async readResourceToc(containerFileName, exeAnchorNeedle = '', maxEntries = 256) {
    const resInfo = this.isoFiles.get(containerFileName.toUpperCase());
    if (!resInfo) throw new Error(`${containerFileName} not found on disc.`);
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 4096) {
      throw new Error(`Invalid resource table entry limit: ${maxEntries}.`);
    }
    const tocSize = (maxEntries + 1) * 8;
    if (tocSize > resInfo.size) {
      throw new Error(`Resource table entry limit exceeds ${containerFileName} size.`);
    }
    const tocBytes = await this.readUserData(resInfo.lba, tocSize);
    const dvToc = viewOf(tocBytes);
    const rawEntries = [];
    let terminated = false;
    for (let i = 0; i <= maxEntries; i++) {
      const relSec = dvToc.getUint32(i * 8, true);
      const size = dvToc.getUint32(i * 8 + 4, true);
      if (relSec === 0 && size === 0) {
        terminated = true;
        break;
      }
      if (i === maxEntries) {
        throw new Error(`Resource table exceeded its configured maximum of ${maxEntries} entries.`);
      }
      if (!size) throw new Error(`Resource entry ${i} has an LBA but zero size.`);
      rawEntries.push({ index: i, relSec, absLba: resInfo.lba + relSec, size });
    }
    if (!terminated) {
      throw new Error(`Resource table exceeded its configured maximum of ${maxEntries} entries.`);
    }

    const exeInfo = this.isoFiles.get(this.exeName);
    const exe = await this.readUserData(exeInfo.lba, exeInfo.size);
    const dvExe = viewOf(exe);
    const tAddr = dvExe.getUint32(0x18, true);
    const strOff = exeAnchorNeedle ? findBytes(exe, new TextEncoder().encode(exeAnchorNeedle)) : -1;
    let tblOff = -1;
    if (strOff >= 0) {
      const ptrBytes = new Uint8Array(4);
      new DataView(ptrBytes.buffer).setUint32(0, tAddr + (strOff - 0x800), true);
      tblOff = findBytes(exe, ptrBytes);
    }

    const entries = rawEntries.map((e, i) => {
      let p = `ENTRY_${String(i).padStart(3, '0')}`;
      if (tblOff >= 0 && tblOff + (i + 1) * 4 <= exe.length) {
        const ptr = dvExe.getUint32(tblOff + i * 4, true);
        const sOff = 0x800 + (ptr - tAddr);
        if (sOff >= 0 && sOff < exe.length) {
          let end = sOff;
          while (end < exe.length && exe[end] !== 0) end++;
          p = new TextDecoder('ascii').decode(exe.subarray(sOff, end)).replace(/\//g, '\\').toUpperCase();
        }
      }
      return { ...e, path: p, name: p.split('\\').pop(), form2: p.endsWith('.XAR') || p.endsWith('.STR') };
    });
    return { resLba: resInfo.lba, entries };
  }
}
