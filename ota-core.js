/* Ink Studio — .eslfw firmware package parsing and signature checks.
 *
 * Two manifest versions are in the field, and the header's own byte 4 selects the layout:
 *
 *   v1: 116 B header, manifest (signed/digested prefix) = bytes [0, 52), signature at [52, 116)
 *       0   4  "ESLF"
 *       4   1  manifest version (1)
 *       5   1  key id (0 or 1)
 *       6   2  reserved
 *       8   4  image length (little endian)
 *      12   4  image CRC-32 (zlib, little endian)
 *      16   4  sequence (little endian, anti-downgrade)
 *      20  32  SHA-256(image)
 *      52  64  ECDSA P-256 signature over SHA-256(bytes [0, 52)), r||s big endian
 *
 *   v2: 124 B header, manifest = bytes [0, 60), signature at [60, 124)
 *       0..52  identical to v1
 *      52   2  product_id (little endian)
 *      54   1  image type
 *      55   1  reserved
 *      56   4  layout id (little endian)
 *      60  64  ECDSA P-256 signature over SHA-256(bytes [0, 60))
 *
 * The blob META is `object_id[12] || header`, so its length is 128 B for v1 and 136 B for v2.
 * Nothing in this file knows the device model: the caller matches the parsed product/type/layout
 * against the tag's CAPS and lets the tag do the final check before it erases anything.
 *
 * This file has no DOM dependency so it can be loaded by the page and by Node.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OTA_CORE = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Both descriptors, selected by the package's own version byte. Adding a version here is the one
  // place a layout change has to be registered.
  const VERSIONS = {
    1: { header: 116, manifest: 52, sig: 52, sigLen: 64, metaLen: 12 + 116 },
    2: { header: 124, manifest: 60, sig: 60, sigLen: 64, metaLen: 12 + 124 },
  };
  // v1 values remain exported because the pre-v2 callers spell the header size that way.
  const HEADER = VERSIONS[1].header;
  const MANIFEST = VERSIONS[1].manifest;
  const META_LEN = { 1: VERSIONS[1].metaLen, 2: VERSIONS[2].metaLen };
  const MIN_IMAGE = 0x1000;       // 4 KiB, the tag's lower bound
  const MAX_IMAGE = 0x2D000;      // 180 KiB，TAG_LAYOUT_KIB=180 的槽上限（旧 128 KiB 槽用 {max: 0x20000} 复核）

  // Products from docs/BLE_BLOB_TRANSFER_PLAN.md §3.2.  This is a description table for the UI and
  // for error text; acceptance is always the tag's decision, never a model branch in the page.
  const PRODUCTS = {
    0x0001: 'TLSR8359 7.5"',
    0x0002: 'TLSR8250 2.13"',
    0x0003: 'TLSR8250 4.2"',
  };

  // The two public halves compiled into firmware/tag-tlsr8359-ble/src/crypto.c.
  // key id 0 = ota_pubkey.h, key id 1 = ota_pubkey1.h.
  const KEY_HEX = {
    0: '93889f46a6599bd1c2e2c272c42e68f5f0c85b58fb92c4d8994494bdbbe73ae0' +
       'ce13fd6335df45acf68ba4116d6391a03f4875e92a8d456ade85525d038cfd4c',
    1: '6358013a8921ea09037dbe4361f774747ea2e6075f9db292d0dd70181346e5bb' +
       '401b9ae874ee550e8e875ab157fec714897d8279205b44f58a83ffef01f3855e',
  };

  function hexToBytes(hex) {
    if (hex.length % 2) throw new Error('十六进制长度不是偶数');
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  const KEYS = {};
  for (const [id, hex] of Object.entries(KEY_HEX)) KEYS[id] = hexToBytes(hex);

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    throw new Error('固件包必须是 Uint8Array / ArrayBuffer');
  }

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function hex(bytes) {
    let out = '';
    for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
    return out;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  // The header descriptor for a manifest version, or null. Exposed so the page can print what it
  // would accept instead of guessing a header length.
  function describeVersion(ver) {
    const desc = VERSIONS[ver];
    if (!desc) return null;
    return { ver, header: desc.header, manifest: desc.manifest, sig: desc.sig, metaLen: desc.metaLen };
  }

  function parsePackage(value, options = {}) {
    const max = options.max || MAX_IMAGE;
    const buf = toBytes(value);
    if (buf.length < 5) {
      throw new Error('文件太小，不是 .eslfw 固件包（至少 ' + (HEADER + MIN_IMAGE) + ' B）');
    }
    if (String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== 'ESLF') {
      throw new Error('magic 不是 ESLF：这不是签名过的固件包');
    }
    // The version byte is the file's own declaration, so an unknown layout is refused before any
    // length or signature field is trusted. Never fall back to v1 for an unknown value.
    const ver = buf[4];
    const desc = VERSIONS[ver];
    if (!desc) throw new Error('不支持的固件包版本 ' + ver);
    if (buf.length < desc.header + MIN_IMAGE) {
      throw new Error('文件太小，不是 v' + ver + ' .eslfw 固件包（至少 ' + (desc.header + MIN_IMAGE) + ' B）');
    }
    const view = new DataView(buf.buffer, buf.byteOffset, desc.header);
    const keyId = buf[5];
    const len = view.getUint32(8, true);
    const crc = view.getUint32(12, true);
    const seq = view.getUint32(16, true);
    if (keyId > 1) throw new Error('未知的 OTA 密钥编号 ' + keyId);
    if (len < MIN_IMAGE || len > max) {
      throw new Error('镜像长度 ' + len + ' B 超出 4 KiB–' + max + ' B');
    }
    if (buf.length < desc.header + len) {
      throw new Error('包长度不符：声明 ' + len + ' B，头部加镜像应为 ' + (desc.header + len) +
        ' B，实际 ' + buf.length + ' B');
    }
    const image = buf.subarray(desc.header, desc.header + len);
    const resource = buf.subarray(desc.header + len);
    // v2 adds the signed target tuple at 52..60. v1 has no such fields; keep them null so callers
    // can tell "the package does not say" from "the package says 0" (0 is reserved/illegal anyway).
    const product = ver >= 2 ? view.getUint16(52, true) : null;
    const imageType = ver >= 2 ? buf[54] : null;
    const layout = ver >= 2 ? view.getUint32(56, true) : null;
    let resourceVersion = 0;
    if (resource.length) {
      if (resource.length < 40 || resource.length > 0x1e000 || len % 256 ||
          String.fromCharCode(...resource.subarray(0, 4)) !== 'RPK1' ||
          String.fromCharCode(...image.subarray(len - 40, len - 36)) !== 'RDEP') {
        throw new Error('包长度不符或附带的 RPK1 格式无效');
      }
      const rpk = new DataView(resource.buffer, resource.byteOffset, resource.length);
      const dep = new DataView(image.buffer, image.byteOffset + len - 40, 40);
      resourceVersion = rpk.getUint32(8);
      const count = rpk.getUint16(14);
      const indexEnd = 40 + 24 * count;
      if (!resourceVersion || dep.getUint32(4, true) !== resourceVersion ||
          rpk.getUint16(4) !== 1 || rpk.getUint16(6) !== 40 || rpk.getUint16(12) !== 6 ||
          !count || count > 64 || indexEnd >= resource.length || rpk.getUint32(16) !== 40 ||
          rpk.getUint32(20) !== resource.length || rpk.getUint32(32) !== 1 ||
          rpk.getUint32(36) !== crc32(resource.subarray(0, 36)) ||
          rpk.getUint32(24) !== crc32(resource.subarray(40, indexEnd)) ||
          rpk.getUint32(28) !== crc32(resource.subarray(indexEnd))) {
        throw new Error('附带的 RPK1 版本或校验不符');
      }
    }
    const body = buf.subarray(desc.header);
    return {
      ver, keyId, len, crc, seq,
      headerLen: desc.header,
      metaLen: desc.metaLen,
      product, imageType, layout,
      productName: product != null ? (PRODUCTS[product] || ('product 0x' + product.toString(16))) : null,
      sha: buf.subarray(20, 52),
      sig: buf.subarray(desc.sig, desc.header),
      manifest: buf.subarray(0, desc.manifest),
      image, resource, resourceVersion, body,
      bodyCrc: resource.length ? crc32(body) : crc,
      header: buf.subarray(0, desc.header),
      total: buf.length,
    };
  }

  async function verifyPackage(pkg, options = {}) {
    const subtle = options.subtle || (globalThis.crypto && globalThis.crypto.subtle);
    if (!subtle) throw new Error('当前浏览器不支持 WebCrypto，无法校验签名');
    const image = pkg.image;
    const actualCrc = crc32(image);
    const digest = new Uint8Array(await subtle.digest('SHA-256', image));
    const crcOk = actualCrc === pkg.crc;
    const shaOk = bytesEqual(digest, pkg.sha);
    if (pkg.resource?.length) {
      const resourceSha = new Uint8Array(await subtle.digest('SHA-256', pkg.resource));
      if (!bytesEqual(resourceSha, image.subarray(image.length - 32))) {
        throw new Error('RPK1 与签名镜像中的 SHA-256 不匹配');
      }
    }
    const keyBytes = (options.keys && options.keys[pkg.keyId]) || KEYS[pkg.keyId];
    let sigOk = false;
    if (keyBytes) {
      // WebCrypto's ECDSA "raw" key is the uncompressed point 04 || X || Y,
      // while the firmware headers store X || Y (64 B).
      const point = new Uint8Array(1 + keyBytes.length);
      point[0] = 0x04;
      point.set(keyBytes, 1);
      const key = await subtle.importKey(
        'raw', point, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      // WebCrypto's ECDSA verify hashes `manifest` with SHA-256 and expects r||s,
      // exactly the construction fw_sign.py writes. `manifest` is 52 B for v1 and 60 B for v2,
      // so the same call covers both versions.
      sigOk = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, pkg.sig, pkg.manifest);
    }
    return {
      crc: actualCrc,
      sha: digest,
      crcOk,
      shaOk,
      sigOk,
      ok: crcOk && shaOk && sigOk,
    };
  }

  // ---------------------------------------------------------------- unified object transport
  //
  // The 2026-12-04 firmware speaks one bulk transport on 0xA001, answered on 0xA002 (attribute or
  // notification, depending on the tag):
  //
  //   0x20 <kind:1> <len:4> <crc:4> <seq:4> <meta_len:1> <meta...>  -> A0 <status:1> <resume:4>
  //   0x21 <off:4> <bytes>                                         -> A1 <status:1> <received:4>
  //   0x22 <sha:32> <sig:64> [key id]                              -> A2 <status:1> <len:4> <verified:1>
  //   0x23                                                         -> A3 <status:1> <state:1> <received:4> ...
  //   0x24                                                         -> A4 <status:1>
  //   0x29 <echo:2>                                                 -> A9 <status:1> <state:1> <accepted:4> <drained:4> <last:1> <echo:2>
  //   0x2E                                                         -> AE <status:1> ?? <features:1>
  //
  // kind 0 is the firmware slot (the only kind a package push uses). DATA is *offset addressed*: the tag
  // answers with the number of bytes it has, and anything below that is a resend, not a second object.
  //
  // Both older senders are dead on these images: the 13-byte BEGIN this page used before (0x20 <len><crc>
  // <seq>) is rejected because the frame must carry a kind and a meta length, and the Blob v1 service is
  // gone from the tag entirely. That is why this module grew a sender.
  const OBJ = {
    BEGIN: 0x20, DATA: 0x21, END: 0x22, STATUS: 0x23, ABORT: 0x24, FLUSH: 0x29, HELLO: 0x2e,
    KIND_SLOT: 0,
  };
  const OBJ_FEAT_FLUSH = 0x10;     // HELLO feature byte: 0x29 accepted/drained probe
  // Wire statuses (shared by both tags; 15 is the 8250 R's anti-downgrade answer).
  const OBJ_STATUS = {
    0: 'OK',
    3: '参数不合理',
    5: '忙（上一个对象还没结束）',
    6: 'Flash 出错',
    7: '状态不允许',
    8: '顺序不对',
    9: '对象太大',
    11: '长度不符',
    13: 'CRC 不符',
    15: '降级被拒（seq 不比价签新）',
    16: '稍后再试',
  };
  const OBJ_STATE = { 0: '空闲', 1: '接收中', 3: '已完成', 4: '失败' };
  // One 0x23 per this many bytes. The tag's own `received` is the only fact that survives a link drop:
  // an 0xA1 per frame is advisory (flash lags the ATT acknowledgement), so the resync is done on the
  // status frame instead of trusting the write acknowledgements.
  const OBJ_SYNC_BYTES = 8192;
  const OBJ_MIN_MTU = 101;        // 0x22 carries 97 bytes of payload
  /* Block mode (docs/DEVICE_CAPS_PLAN.md §7). The gateway's block endpoint takes a body of up to
   * 8 KiB and puts the 0x21 framing on the tag itself, so one HTTP request replaces ~19 answered ATT
   * writes; that is the whole difference between a page-driven OTA at 0.67 KB/s and the CLI's
   * 1.8 KB/s. OBJ_BLOCK is the body size, OBJ_SEG/OBJ_SEGWAIT/OBJ_WIN/OBJ_GAP are what
   * tools/objpush.py passes for the 8359 profile (blk 4096, seg 2048, segwait 1500, w 4, gap 3) -
   * those are the settings the 1.8 KB/s was measured with, not an invented default. */
  const OBJ_BLOCK = 4096;
  const OBJ_BLOCK_MIN = 512;      // the endpoint refuses a shorter body
  const OBJ_SEG = 2048;
  const OBJ_SEGWAIT = 1500;
  const OBJ_WIN = 4;
  const OBJ_GAP = 3;
  /* A block that made no forward progress is retried this many times. The 8250's BLE ring can drop one
   * 1 KiB leg and recover on the very next request (measured 2026-12-18); the old loop threw on the
   * first 502 even though the tag's 0x23 frontier was still advancing. */
  const OBJ_BLOCK_RETRIES = 3;
  /* How long to wait for the A0 to 0x20. The 8359 slot's BEGIN answers in well under a second; the
   * 8250's `img_cmd_begin()` erases 12 U5 sectors *before* it answers, which is why objpush.py's
   * 8250 profile uses begin_wait 30 s. A timeout is NOT a reason to resend 0x20 - the session is
   * already open on the tag, and a second BEGIN is answered with status 7 (objcore.c: one session,
   * 0x24 first). */
  const OBJ_BEGIN_MS = 60000;
  const OBJ_BEGIN_MS_8250 = 30000;
  const OBJ_ERR_STATE = 7;        // "状态不允许": a session was already receiving
  const OBJ_ERR_AGAIN = 16;       // "稍后再试": the 8250's panel is still powering on - resend BEGIN

  function putU32(out, at, value) {
    out[at] = value & 255;
    out[at + 1] = (value >>> 8) & 255;
    out[at + 2] = (value >>> 16) & 255;
    out[at + 3] = (value >>> 24) & 255;
  }

  /* 0x20 BEGIN <kind:1> <len:4> <crc:4> <seq:4> <meta_len:1> <meta...>.
   * `meta` is absent for the firmware slot (kind 0) and 12 bytes for the planes (kind 1/2, the frame
   * id) and the asset pack (kind 3, the object id). */
  function objBegin(kind, len, crc, seq, meta) {
    const extra = meta ? Array.from(meta) : [];
    if (extra.length > 12) throw new Error('0x20 的 META 最多 12 字节');
    const frame = new Uint8Array(15 + extra.length);
    frame[0] = OBJ.BEGIN;
    frame[1] = kind & 255;
    putU32(frame, 2, len >>> 0);
    putU32(frame, 6, crc >>> 0);
    putU32(frame, 10, seq >>> 0);
    frame[14] = extra.length;
    frame.set(extra, 15);
    return frame;
  }

  /* The 12-byte object id a kind-1/2/3 session carries. Its only job is to let the tag tell "the same
   * object again" (resume) from "a different one" (start over), so it is derived from the object
   * itself: kind + length + CRC-32. Deterministic across reloads, which is what a resume needs. */
  function objId(kind, len, crc) {
    const id = new Uint8Array(12);
    id[0] = kind & 255;
    putU32(id, 1, len >>> 0);
    putU32(id, 5, crc >>> 0);
    id[9] = 0x49; // 'I'
    id[10] = 0x44; // 'D'
    id[11] = 1;
    return id;
  }

  function objData(off, body, from, count) {
    const frame = new Uint8Array(5 + count);
    frame[0] = OBJ.DATA;
    putU32(frame, 1, off >>> 0);
    frame.set(body.subarray(from, from + count), 5);
    return frame;
  }

  /* The two tags disagree by one byte: 8359's firmware sink takes <op><sha:32><sig:64><keyid> (98 B,
   * src/objpush.c:46) while the 8250's R takes exactly 97 B and no key id (rcmd.c:143: `if (n != 97)`).
   * With no key id the receiver uses its own default key, which is what R has always done. The caller
   * picks the shape from the tag's HELLO (a 6-byte answer is the 8359 family, `AE 01` is R). */
  function objEnd(sha, sig, keyId, withKeyId = true) {
    const frame = new Uint8Array(withKeyId ? 98 : 97);
    frame[0] = OBJ.END;
    frame.set(sha, 1);
    frame.set(sig, 33);
    if (withKeyId) frame[97] = keyId & 255;
    return frame;
  }

  /* The app kinds carry no signature. The planes are checked against the CRC the BEGIN declared, the
   * asset pack re-reads its own FNT1 directory, so the END payload is empty: tools/objpush.py's
   * build_end() is exactly this one byte (`b"\x22"`), and the receivers accept n == 1 there
   * (rcmd.c's appliance kinds) - unlike the firmware slot, whose 0x22 carries sha+sig+key id. */
  function objEndApp() {
    return new Uint8Array([OBJ.END]);
  }

  function objStatus() {
    return new Uint8Array([OBJ.STATUS]);
  }

  function objAbort() {
    return new Uint8Array([OBJ.ABORT]);
  }

  let flushSeq = 0;
  function objFlush(seq) {
    return new Uint8Array([OBJ.FLUSH, seq & 255, (seq >>> 8) & 255]);
  }

  /* Feature-gate the durable probe. The page already asks HELLO in some paths; this helper is for the
   * card/font paths that have not. An old or silent image returns false and keeps the legacy flow. */
  async function objFlushSupported(ble) {
    if (!ble || typeof ble.command !== 'function') return false;
    try {
      const hello = await ble.command(new Uint8Array([OBJ.HELLO]),
        (p) => p[0] === 0xae && p.length >= 2, 4000, 'HELLO');
      return hello.length >= 6 && (hello[5] & OBJ_FEAT_FLUSH) !== 0;
    } catch (e) {
      return false;
    }
  }

  /* Read-only 0x29. The echo is in the matcher, not just checked afterwards: on 8250 the answer lives in
   * the mirrored 0xA002 attribute, and a predicate on opcode alone can satisfy itself with the previous
   * same-opcode answer before this request has reached the tag. */
  async function objFlushState(ble) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const seq = (++flushSeq) & 0xffff;
      let r;
      try {
        r = await ble.command(objFlush(seq),
          (p) => p[0] === 0xa9 && p.length >= 14 &&
            (p[12] | (p[13] << 8)) === seq, 5000, '读取落盘进度（0x29）');
      } catch (e) {
        lastError = e;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 40));
        continue;
      }
      if (r[1] !== 0) {
        throw new Error('价签拒绝进度查询（0x29）：' + (OBJ_STATUS[r[1]] || ('状态 0x' + r[1].toString(16))));
      }
      return {
        status: r[1], state: r[2],
        accepted: (r[3] | (r[4] << 8) | (r[5] << 16) | (r[6] << 24)) >>> 0,
        drained: (r[7] | (r[8] << 8) | (r[9] << 16) | (r[10] << 24)) >>> 0,
        lastError: r[11], echo: seq,
      };
    }
    throw lastError || new Error('0x29 进度查询没有匹配的回显');
  }

  /* Stop at this batch boundary until the sink has consumed the accepted full pages. The final partial
   * page is deliberately left to 0x22; the asset sink keeps its first 512 B header in RAM until commit,
   * so drained is not a flash offset and must never become a resume checkpoint. */
  async function waitDrained(ble, acceptedTarget, timeoutMs = 8000, first = null) {
    const target = acceptedTarget - (acceptedTarget % 256);
    const deadline = Date.now() + timeoutMs;
    let f = first;
    for (;;) {
      if (!f) f = await objFlushState(ble);
      if (f.state !== 1) {
        throw new Error('价签对象状态已变为 ' + (OBJ_STATE[f.state] || ('state ' + f.state)) +
          '，等待落盘时中断');
      }
      if (f.accepted < acceptedTarget) {
        throw new Error('价签只确认到 ' + f.accepted.toLocaleString() + ' B，本地已发到 ' +
          acceptedTarget.toLocaleString() + ' B：拒绝盲目重发');
      }
      if (f.drained >= target) return f;
      if (Date.now() >= deadline) {
        throw new Error('等待落盘超时：accepted=' + f.accepted.toLocaleString() +
          ' drained=' + f.drained.toLocaleString() + ' target=' + target.toLocaleString());
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      f = null;
    }
  }

  /* Push one object over the unified object transport.
   *
   * `ble` is the page's transport (Web Bluetooth or the gateway's HTTP relay); it has to provide
   * queryMtu(), command(frame, matcher, timeoutMs, what) and writeWithResponse(frame) - the same three the
   * legacy sender already used, so both hosts work unchanged. It MAY provide
   * objPushBlock(off, bytes, opts), which sends one block body to the gateway's POST /api/ble/obj/push
   * (docs/DEVICE_CAPS_PLAN.md §7) and answers { ok, tag, sent, short }; `tag` is the byte count the tag
   * itself acknowledged. Without it (Web Bluetooth) every byte goes out as a 0x21 frame, one answered
   * write per packet - correct, and ~2.7x slower.
   *
   * hooks:
   *   kind         object kind (0 firmware slot, 1/2 plane, 3 asset/font pack). Default 0.
   *   meta         0..12 byte META for kinds 1/2/3 (frame id / object id). Default none.
   *   blockMode    false forces the per-frame path even when the transport offers the block endpoint.
   *   legacyBlock  use the separate installer path for 8250 R.
   *   blockSize    legacy block body size; default OBJ_BLOCK (4096).
   *   seg          legacy bytes per acknowledged leg; default OBJ_SEG (2048).
   *   endWithKeyId false sends the 8250 R's 97-byte 0x22 (no key id).
   *   endPayload   false sends a bare 0x22 (no sha/sig/key id) - the app kinds 1/2/3, whose sink
   *                verifies the body itself.
   *   durable      true enables 0x29 stop-and-wait for kind 3/4; the caller must have checked
   *                OBJ_FEAT_FLUSH. Default false keeps older hosts and old tags on the old path.
   *
   * Returns { ok, resumeFrom, verified, frames, blocks }. Throws with a readable message for every
   * refusal; a refusal means the tag did not start (or aborted) a session, so nothing was installed.
   */
  async function objPush(ble, pkg, hooks = {}) {
    const target = ble.selectedDevice?.()?.addr;
    try {
      return await objPushOnce(ble, pkg, hooks);
    } catch (error) {
      if ((hooks.kind !== 3 && hooks.kind !== 4) || !error.retryBeforeCommit ||
          !target || typeof ble.reconnectObject !== 'function') throw error;
      if (!await ble.reconnectObject(target).catch(() => false)) throw error;
      if (hooks.log) hooks.log('链路已重连，读取新会话的 A0 偏移后重试');
      return objPushOnce(ble, pkg, hooks);
    }
  }

  async function objPushOnce(ble, pkg, hooks) {
    const log = hooks.log || function () {};
    const stage = hooks.stage || function () {};
    const progress = hooks.progress || function () {};
    const body = pkg.body;
    const kind = hooks.kind === undefined ? OBJ.KIND_SLOT : hooks.kind;
    const meta = hooks.meta || null;
    const durable = hooks.durable === true;
    // Only the firmware slot's END carries sha+sig+key id, and only that frame is over 100 B; an
    // app-kind session ends with a bare 0x22 and works on any MTU.
    const endApp = hooks.endPayload === false;
    const mtu = await ble.queryMtu();
    if (!endApp && mtu < OBJ_MIN_MTU) {
      throw new Error('当前 ATT MTU 为 ' + mtu + '，0x22 的 97 B 帧需要至少 ' + OBJ_MIN_MTU +
        '，请换设备或靠近价签');
    }
    const chunk = Math.min(220, mtu - 8);
    // The endpoint only exists on a gateway; a direct-Bluetooth transport has none.
    let block = typeof ble.objPushBlock === 'function' && hooks.blockMode !== false
      ? ble.objPushBlock.bind(ble) : null;
    const windowed = block && !hooks.legacyBlock;
    // "adapting down for small objects": never ask for a block bigger than the object, and never
    // below the endpoint's floor.
    const wantBlock = Number.isFinite(Number(hooks.blockSize)) && Number(hooks.blockSize) > 0
      ? Number(hooks.blockSize) : OBJ_BLOCK;
    const blockSize = Math.max(OBJ_BLOCK_MIN, Math.min(wantBlock, body.length));
    let blocks = 0;
    let stalled = 0;

    stage('检查');
    const beginTimeout = hooks.beginTimeoutMs || OBJ_BEGIN_MS;
    const deadline = Date.now() + beginTimeout;
    const abortSession = (what) => ble.command(objAbort(),
      (p) => p[0] === 0xa4 && p.length >= 2, 4000, what);
    let begins = 0, again = 0;
    /* One 0x20, with the whole begin window as its answer timeout. A timeout is NOT a resend: the
     * tag's session is already open (it just has not told us), and a second BEGIN would be answered
     * with status 7. */
    const beginOnce = async () => {
      begins++;
      try {
        return await ble.command(objBegin(kind, pkg.len, pkg.crc, pkg.seq, meta),
          (p) => p[0] === 0xa0 && p.length === 6, Math.max(1000, deadline - Date.now()),
          '对象会话开始（0x20）');
      } catch (e) {
        if (/超时|timeout/i.test(String((e && e.message) || e))) {
          throw new Error('0x20 在 ' + Math.round(beginTimeout / 1000) + ' 秒内没有应答：价签可能已经开始会话' +
            '（擦除很慢），所以这里不重发 0x20。重试时页面会先发 0x24 把它清掉。');
        }
        throw e;
      }
    };
    /* Status 16 (OBJ_ERR_AGAIN) is the 8250's "the panel is still powering on": it deliberately
     * refuses BEGIN while PANEL_START settles and has NOT opened a session, so re-sending is safe
     * (objpush.py's open_obj() loops on it inside its begin_wait). Repeat every ~300 ms until the
     * begin window is gone, then say so instead of surfacing a status the user cannot act on. */
    const begin = async () => {
      for (;;) {
        const a = await beginOnce();
        if (a[1] !== OBJ_ERR_AGAIN) return a;
        again++;
        if (Date.now() + 300 >= deadline) {
          throw new Error('0x20 一直被回答「' + (OBJ_STATUS[OBJ_ERR_AGAIN] || OBJ_ERR_AGAIN) +
            '」（屏幕还在启动）：' + Math.round(beginTimeout / 1000) + ' 秒的窗口用完了（' + begins +
            ' 次 BEGIN，最后状态 ' + a[1] + '）。超时的 0x20 不重发；重试时页面会先发 0x24。');
        }
        log('0x20 回答「' + (OBJ_STATUS[a[1]] || a[1]) + '」（屏幕还在启动），300 ms 后重发 BEGIN（第 ' +
          (again + 1) + ' 次）');
        await new Promise((r) => setTimeout(r, 300));
      }
    };
    let a0 = await begin();
    if (a0[1] === OBJ_ERR_STATE && hooks.abortFirst) {
      // objpush.py's --abort-first, in the one place a stale session can appear: an earlier run
      // that died before its 0x22/0x24 left the tag in ST_RECV, and from then on *every* BEGIN is
      // answered 7 until a 0x24 arrives. One abort, one retry, then report the tag's own status.
      log('0x20 回答「' + (OBJ_STATUS[a0[1]] || a0[1]) + '」：价签上还挂着一个会话，发 0x24 后只重试一次');
      await abortSession('清掉僵死会话（0x24）').catch(() => log('0x24 没有应答，继续重试 0x20'));
      a0 = await begin();
      if (a0[1] === OBJ_ERR_STATE) {
        throw new Error('价签拒绝开始：' + (OBJ_STATUS[a0[1]] || ('状态 0x' + a0[1].toString(16))) +
          '（0x24 已清过一次，仍有会话在收：先用 CLI 收尾或让价签超时复位）');
      }
    }
    if (a0[1] !== 0) {
      const why = OBJ_STATUS[a0[1]] || ('状态 0x' + a0[1].toString(16));
      if (a0[1] === 3) {
        throw new Error('这个镜像不收 kind ' + kind + '（' + why + '）：8250 的固件要走 R，8359 要确认构建里带 ' +
          'TAG_OTA_SLOT；平面/字库走各自的 kind。');
      }
      throw new Error('价签拒绝开始：' + why);
    }
    let off = a0[2] | (a0[3] << 8) | (a0[4] << 16) | (a0[5] << 24);
    off = off >>> 0;
    if (off > body.length) throw new Error('价签报告的续传点 ' + off + ' 超过镜像长度 ' + body.length);
    const resumeFrom = off;
    if (off) log('0x20 已接受：从 ' + off.toLocaleString() + ' B 续传（断链前的检查点）');
    else log('0x20 已接受：从 0 开始，' + body.length.toLocaleString() + ' B');
    progress(off, body.length);

    // One 0x23 question: the tag's own "how many bytes do I have". Throws when the tag has stopped
    // accepting (a failed session), which no retry can fix.
    const askTag = async () => {
      const st = await ble.command(objStatus(), (p) => p[0] === 0xa3 && p.length >= 11, 8000,
        '读取接收进度（0x23）');
      const state = st[2];
      const received = (st[3] | (st[4] << 8) | (st[5] << 16) | (st[6] << 24)) >>> 0;
      if (st[1] !== 0 || state !== 1) {
        throw new Error('价签已停止接收（' + (OBJ_STATE[state] || ('state ' + state)) + '，last 0x' +
          (st[9] | 0).toString(16) + '）');
      }
      return received;
    };

    const is404 = (e) => !!(e && (e.status === 404 || e.statusCode === 404 ||
      /(^|\D)404(\D|$)/.test(String((e && e.message) || e))));

    let nextSync = off + OBJ_SYNC_BYTES;
    let nextFlush = off + 1024;
    let ending = false;
    let sawA2 = false;
    const readStatus = async () => {
      const st = await ble.command(objStatus(), (p) => p[0] === 0xa3 && p.length >= 11, 4000,
        '核对收尾状态（0x23）');
      return {
        status: st[1], state: st[2],
        received: (st[3] | (st[4] << 8) | (st[5] << 16) | (st[6] << 24)) >>> 0,
        lastError: st[9], verified: st[10],
      };
    };
    try {
      while (windowed && off < body.length) {
        const end = Math.min(off + 8192, body.length);
        const bytes = body.subarray(off, end);
        for (let attempt = 0; ; attempt++) {
          let answer;
          try {
            answer = await block(off, bytes, { crc: pkg.crc >>> 0 });
          } catch (error) {
            if (!(error instanceof TypeError) || attempt === OBJ_BLOCK_RETRIES) throw error;
            continue;
          }
          if (answer.ok && answer.tag === end &&
              (end < body.length || answer.drained >= Math.floor(end / 256) * 256)) break;
          if (!answer.retry || attempt === OBJ_BLOCK_RETRIES) {
            throw new Error('对象块偏移 ' + off + '：' + (answer.error || '网关未确认完整数据'));
          }
        }
        blocks++;
        off = end;
        progress(off, body.length);
      }
      while (off < body.length) {
        if (block) {
          const size = Math.min(blockSize, body.length - off);
          let answer = null;
          try {
            answer = await block(off, body.subarray(off, off + size), {
              legacy: true,
              seg: Math.min(Number.isFinite(Number(hooks.seg)) && Number(hooks.seg) >= OBJ_BLOCK_MIN
                ? Number(hooks.seg) : OBJ_SEG, size),
              segwait: OBJ_SEGWAIT, win: OBJ_WIN, gap: OBJ_GAP,
            });
          } catch (e) {
            if (is404(e)) {
              // An old gateway has no /api/ble/obj/push: the per-frame 0x21 path is the fallback.
              block = null;
              log('网关没有 /api/ble/obj/push（' + ((e && e.message) || e) + '），退回逐帧 0x21');
              continue;
            }
            throw e;
          }
          blocks++;
          const tag = answer && Number.isFinite(Number(answer.tag)) ? Number(answer.tag) >>> 0 : 0;
          let received = tag > off ? tag : 0;
          let lastFlush = null;
          // §7: reconcile after every block. In durable mode 0x29 replaces the old 0x23 read: it returns
          // the same accepted frontier plus the sink-consumed frontier, so the next block is not sent until
          // the tag has actually consumed this one. On 8250 the first 512 B stay in RAM as the pack header;
          // `drained` is sink progress, not a flash offset, and is never used as a resume checkpoint.
          if (durable) {
            lastFlush = await objFlushState(ble);
            if (lastFlush.state !== 1) {
              throw new Error('价签已停止接收（' + (OBJ_STATE[lastFlush.state] || ('state ' + lastFlush.state)) +
                '，last 0x' + lastFlush.lastError.toString(16) + '）');
            }
            received = lastFlush.accepted;
          } else {
            try {
              const got = await askTag();
              if (!received || got < received) received = got;
            } catch (e) {
              const fatal = /停止接收|state/.test(String((e && e.message) || e));
              if (fatal) throw e;
              log('进度查询失败，继续发送：' + ((e && e.message) || e));
            }
          }
          if (!received || received <= off) {
            // No forward progress: one more frontier read before giving up, exactly like the CLI's fallback.
            if (durable) {
              lastFlush = await objFlushState(ble);
              if (lastFlush.state !== 1) {
                throw new Error('价签已停止接收（' + (OBJ_STATE[lastFlush.state] || ('state ' + lastFlush.state)) +
                  '，last 0x' + lastFlush.lastError.toString(16) + '）');
              }
              received = lastFlush.accepted;
            } else {
              received = await askTag();
            }
            if (received <= off) {
              if (stalled < OBJ_BLOCK_RETRIES) {
                stalled++;
                log('这一块没有进展（价签停在 ' + received.toLocaleString() + ' B），重试 ' +
                  stalled + '/' + OBJ_BLOCK_RETRIES + '…');
                continue;
              }
              throw new Error('这一块没有任何进展（价签停在 ' + received.toLocaleString() + ' B）');
            }
          }
          stalled = 0;
          off = Math.min(received, body.length);
          progress(off, body.length);
          if (durable && off < body.length) await waitDrained(ble, off, 8000, lastFlush);
          nextSync = off + OBJ_SYNC_BYTES;
          continue;
        }
        const count = Math.min(chunk, body.length - off);
        await ble.writeWithResponse(objData(off, body, off, count));
        off += count;
        progress(off, body.length);
        // Direct-Bluetooth durable writes use the same 1 KiB batch boundary as the gateway block path.
        // 0x29 is the only authority here: the tag may have accepted fewer frames than the ATT writes
        // suggest. Leave the final partial batch to 0x22, which drains synchronously.
        if (durable && off >= nextFlush && off < body.length) {
          const f = await objFlushState(ble);
          if (f.state !== 1) {
            throw new Error('价签已停止接收（' + (OBJ_STATE[f.state] || ('state ' + f.state)) + '，last 0x' +
              f.lastError.toString(16) + '）');
          }
          if (f.accepted < off) {
            log('价签只确认到 ' + f.accepted.toLocaleString() + ' B，从那里重发（少 ' +
              (off - f.accepted).toLocaleString() + ' B）');
            off = Math.min(f.accepted, body.length);
            progress(off, body.length);
          }
          await waitDrained(ble, off, 8000, f);
          nextFlush = off + 1024;
        }
        if (off >= nextSync && off < body.length) {
          nextSync = off + OBJ_SYNC_BYTES;
          let st = null;
          try {
            st = await ble.command(objStatus(), (p) => p[0] === 0xa3 && p.length >= 11, 8000,
              '读取接收进度（0x23）');
          } catch (e) {
            log('进度查询失败，继续发送：' + ((e && e.message) || e));
          }
          if (st) {
            const state = st[2];
            const received = (st[3] | (st[4] << 8) | (st[5] << 16) | (st[6] << 24)) >>> 0;
            if (st[1] !== 0 || state !== 1) {
              throw new Error('价签已停止接收（' + (OBJ_STATE[state] || ('state ' + state)) + '，last 0x' +
                (st[9] | 0).toString(16) + '）');
            }
            if (received < off) {
              log('价签只确认到 ' + received.toLocaleString() + ' B，从那里重发（少 ' +
                (off - received).toLocaleString() + ' B）');
              off = received;
              nextFlush = Math.min(nextFlush, off + 1024);
              nextSync = Math.min(nextSync, off + OBJ_SYNC_BYTES);
            }
          }
        }
      }

      stage('校验/暂存');
      ending = true;
      const a2 = await ble.command(endApp ? objEndApp()
        : objEnd(pkg.sha, pkg.sig, pkg.keyId, hooks.endWithKeyId !== false),
      (p) => p[0] === 0xa2 && p.length >= 2, 180000, endApp ? '对象收尾（0x22）' : '固件校验（0x22）');
      if (a2[1] !== 0) {
        // The tag answered and explicitly refused the commit; only this case is safe to abort.
        sawA2 = true;
        ending = false;
        throw new Error('价签验签/安装失败：' + (OBJ_STATUS[a2[1]] || ('状态 0x' + a2[1].toString(16))));
      }
      if (windowed) {
        const length = (a2[2] | (a2[3] << 8) | (a2[4] << 16) | (a2[5] << 24)) >>> 0;
        if (a2.length < 7 || length !== body.length || a2[6] !== 1) {
          throw new Error('A2 未确认对象长度和校验结果');
        }
      }
      sawA2 = true;
      progress(body.length, body.length);
      return { ok: true, resumeFrom, verified: a2.length >= 7 ? a2[6] : 1, blocks };
    } catch (error) {
      // 0x22 already reached the tag. A missing A2 is not proof of failure: the commit may have
      // completed, and re-opening the session would erase it. Ask the tag's own status, and never send
      // 0x24 in this window - only A2 (or 0x23 DONE/verified) is authoritative here.
      if (ending && !sawA2) {
        try {
          const st = await readStatus();
          if (st.status === 0 && st.state === 3 && st.verified === 1 && st.received === body.length) {
            progress(body.length, body.length);
            log('A2 没有收到，但 0x23 确认 DONE/verified；按已提交处理');
            return { ok: true, resumeFrom, verified: 1, blocks, a2Recovered: true };
          }
        } catch (ignored) {
          log('A2 丢失后 0x23 也没有应答：状态未知，不发送 0x24，也不再重开对象');
        }
        const unknown = new Error('对象提交状态未知：' + (error.message || error));
        unknown.commitUnknown = true;
        throw unknown;
      }
      try {
        await ble.command(objAbort(), (p) => p[0] === 0xa4 && p.length >= 2, 4000, '放弃对象会话（0x24）');
        log('已发送 0x24 放弃本次会话');
      } catch (ignored) {
        log('放弃会话的 0x24 没有应答；价签会在超时/断链时自己收尾');
      }
      if (windowed && !sawA2) error.retryBeforeCommit = true;
      throw error;
    }
  }

  return {
    HEADER, MANIFEST, META_LEN, VERSIONS, PRODUCTS, MIN_IMAGE, MAX_IMAGE,
    KEYS, describeVersion, parsePackage, verifyPackage, crc32, hex, hexToBytes, bytesEqual,
    OBJ, OBJ_STATUS, OBJ_STATE, OBJ_BLOCK, OBJ_SEG, OBJ_SYNC_BYTES,
    OBJ_FEAT_FLUSH,
    OBJ_BEGIN_MS, OBJ_BEGIN_MS_8250,
    objBegin, objData, objEnd, objEndApp, objStatus, objAbort, objId, objPush,
    objFlush, objFlushSupported, objFlushState, waitDrained,
  };
});
