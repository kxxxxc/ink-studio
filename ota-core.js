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
  //   0x2E                                                         -> AE <status:1> ?? <features:1>
  //
  // kind 0 is the firmware slot (the only kind a package push uses). DATA is *offset addressed*: the tag
  // answers with the number of bytes it has, and anything below that is a resend, not a second object.
  //
  // Both older senders are dead on these images: the 13-byte BEGIN this page used before (0x20 <len><crc>
  // <seq>) is rejected because the frame must carry a kind and a meta length, and the Blob v1 service is
  // gone from the tag entirely. That is why this module grew a sender.
  const OBJ = {
    BEGIN: 0x20, DATA: 0x21, END: 0x22, STATUS: 0x23, ABORT: 0x24, HELLO: 0x2e,
    KIND_SLOT: 0,
  };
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

  function putU32(out, at, value) {
    out[at] = value & 255;
    out[at + 1] = (value >>> 8) & 255;
    out[at + 2] = (value >>> 16) & 255;
    out[at + 3] = (value >>> 24) & 255;
  }

  function objBegin(kind, len, crc, seq) {
    const frame = new Uint8Array(15);
    frame[0] = OBJ.BEGIN;
    frame[1] = kind & 255;
    putU32(frame, 2, len >>> 0);
    putU32(frame, 6, crc >>> 0);
    putU32(frame, 10, seq >>> 0);
    frame[14] = 0;                // meta_len: a firmware package carries no meta
    return frame;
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

  function objStatus() {
    return new Uint8Array([OBJ.STATUS]);
  }

  function objAbort() {
    return new Uint8Array([OBJ.ABORT]);
  }

  /* Push a firmware package over the unified object transport.
   *
   * `ble` is the page's transport (Web Bluetooth or the gateway's HTTP relay); it has to provide
   * queryMtu(), command(frame, matcher, timeoutMs, what) and writeWithResponse(frame) - the same three the
   * legacy sender already used, so both hosts work unchanged.
   *
   * Returns { ok, resumeFrom, verified, frames }. Throws with a readable message for every refusal; a
   * refusal means the tag did not start (or aborted) a session, so nothing was installed.
   */
  async function objPush(ble, pkg, hooks = {}) {
    const log = hooks.log || function () {};
    const stage = hooks.stage || function () {};
    const progress = hooks.progress || function () {};
    const body = pkg.body;
    const mtu = await ble.queryMtu();
    if (mtu < OBJ_MIN_MTU) {
      throw new Error('当前 ATT MTU 为 ' + mtu + '，0x22 的 97 B 帧需要至少 ' + OBJ_MIN_MTU +
        '，请换设备或靠近价签');
    }
    const chunk = Math.max(16, Math.min(220, mtu - 5));

    stage('检查');
    const a0 = await ble.command(objBegin(OBJ.KIND_SLOT, pkg.len, pkg.crc, pkg.seq),
      (p) => p[0] === 0xa0 && p.length === 6, 60000, '对象会话开始（0x20）');
    if (a0[1] !== 0) {
      const why = OBJ_STATUS[a0[1]] || ('状态 0x' + a0[1].toString(16));
      if (a0[1] === 3) {
        throw new Error('这个镜像不收 kind 0 固件（' + why + '）：8250 的固件要走 R，8359 要确认构建里带 ' +
          'TAG_OTA_SLOT；平面/字库不走这条通道。');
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

    let nextSync = off + OBJ_SYNC_BYTES;
    try {
      while (off < body.length) {
        const count = Math.min(chunk, body.length - off);
        await ble.writeWithResponse(objData(off, body, off, count));
        off += count;
        progress(off, body.length);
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
            }
          }
        }
      }

      stage('校验/暂存');
      const a2 = await ble.command(objEnd(pkg.sha, pkg.sig, pkg.keyId, hooks.endWithKeyId !== false),
        (p) => p[0] === 0xa2 && p.length >= 2, 180000, '固件校验（0x22）');
      if (a2[1] !== 0) {
        throw new Error('价签验签/安装失败：' + (OBJ_STATUS[a2[1]] || ('状态 0x' + a2[1].toString(16))));
      }
      progress(body.length, body.length);
      return { ok: true, resumeFrom, verified: a2.length >= 7 ? a2[6] : 1 };
    } catch (error) {
      try {
        await ble.command(objAbort(), (p) => p[0] === 0xa4 && p.length >= 2, 4000, '放弃对象会话（0x24）');
        log('已发送 0x24 放弃本次会话');
      } catch (ignored) {
        log('放弃会话的 0x24 没有应答；价签会在超时/断链时自己收尾');
      }
      throw error;
    }
  }

  return {
    HEADER, MANIFEST, META_LEN, VERSIONS, PRODUCTS, MIN_IMAGE, MAX_IMAGE,
    KEYS, describeVersion, parsePackage, verifyPackage, crc32, hex, hexToBytes, bytesEqual,
    OBJ, OBJ_STATUS, OBJ_STATE, objBegin, objData, objEnd, objStatus, objAbort, objPush,
  };
});