/* Ink Studio — OTA page logic, shared by the standalone studio and the prism-ble HTTP page.
 *
 * Direct Web Bluetooth (TLSR8359, old 0x20 receiver): commands on A001, answers on A002.
 *   0x20 <len u32> <crc u32> <seq u32> [RPK1 len u32]   A0 <rc> <erase_ms u16> <got u32>
 *   0x21 <bytes>                          A1 <got u32> every 4 KiB
 *   0x22 <sha32> <sig64> [key id]         A2 <rc> <copy_ms u16>
 *   0x24                                  A4 <rc>
 *   0x2F                                  A6 <mask> <ms u16> <sha256("abc")[0..7]>
 *
 * Blob contract tags (gateway page, c3/ota-blob.js) never use 0x20/0x23: package checks come from
 * CAPS (total_max / meta_max / flags bit3) and the install verdict comes from the §3.4 OBJECT_STATUS
 * query (0x63) keyed by the original object ID. The package's own version byte picks the header
 * layout (v1 116 B / v2 124 B) in ota-core.js, so there is no per-model branch here.
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const core = window.OTA_CORE;
  const ble = window.INK_BLE;
  const jobs = window.OTA_GATEWAY_JOB;
  const ERRORS = {
    0x20: '状态错误（没有未完成的传输，或当前状态不允许）',
    0x21: '参数不合理',
    0x22: '镜像长度不在当前槽容量内',
    0x23: '降级被拒：这个包的 seq 不比价签在跑的版本新',
    0x24: '收到的字节少于声明长度',
    0x25: 'Flash 内容与收到的数据不符',
    0x26: 'SHA-256 不一致',
    0x27: 'ECDSA 签名验证失败',
    0x28: '槽切换或回滚副本准备失败',
    0x29: '没有可用的回滚副本',
    0x2A: '镜像不是这个槽布局（+0x1C 不是 OAB4）',
  };

  let link = null;
  let pkg = null;
  let uploading = false;
  let verifying = false;
  let ota = null;
  const LEGACY_MAX = 0x20000;
  /* CAPS/1 for the selected tag (docs/DEVICE_CAPS_PLAN.md §3/§6). `limits.slot` is the firmware
   * slot: 0 means this image cannot take a firmware at all and the upload has to say so, not guess
   * 128 KiB. `limits.slot > 0` is the package ceiling. */
  let capsHandle = null;
  let capsAddr = '';
  /* 这台标签说哪套传输。null = 还没问过（每次下发/读状态前问一次 0x2E）：
   *   'obj'     统一对象协议（0x20 kind/len/crc/seq + 0x21 带偏移 + 0x22 sha/sig）—— 2026-12-04 之后
   *             四个镜像都是这一套，HELLO 答 6 B；8250 的 R 答 2 B 的 AE 01，也是这一套
   *   'legacy'  更老的 13 B 0x20 帧标签（直连站一直只支持这一套） */
  let protocol = null;
  // 0x22 的两种长度：8359 要 98 B（带 key id），8250 的 R 只收 97 B（rcmd.c 的 n != 97）。由 HELLO 决定：
  // 6 B 的完整 HELLO 是 8359 家族，2 B 的 AE 01 是 R。
  let objEndWithKeyId = true;
  // 最近一次上传的对象身份。0x23 的全局状态读取已移除，读状态一律按这个 ID 查 §3.4 的 0x63。
  let lastObject = null;

  // 验签在哪里做由宿主决定：浏览器直连时用 WebCrypto（core.verifyPackage），prism-ble 的
  // http 页面没有 crypto.subtle，就换成窗口注入的 OTA_VERIFIER（转发给本板用 mbedtls 验）。
  // 返回值形状一致：{ crc, sha, crcOk, shaOk, sigOk, ok }。
  const verifier = () => (typeof window !== 'undefined' && window.OTA_VERIFIER) || null;
  const verifyPackage = (p) => (verifier() ? verifier()(p) : core.verifyPackage(p));

  const u32le = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  const le32 = (bytes, off) =>
    (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
  const hex32 = (v) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
  const esc = (value) => String(value).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function log(message) {
    const node = $('otaLog');
    if (node.textContent === '就绪。') node.textContent = '';
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    node.textContent += (node.textContent ? '\n' : '') + '[' + stamp + '] ' + message;
    node.scrollTop = node.scrollHeight;
  }

  function status(message, kind = '') {
    const node = $('otaStatus');
    node.hidden = !message;
    node.textContent = message;
    node.className = 'ble-status' + (kind ? ' ' + kind : '');
  }

  function errorText(rc) {
    return ERRORS[rc] || ('状态 0x' + Number(rc).toString(16));
  }

  function connected() {
    return !!link?.connected;
  }

  function capacityNow() {
    if (pkg?.rfw) return 0x30000;
    // 选中固件包时还没连过价签，protocol 是 null —— 那是"不知道"，不是"只支持旧协议"。
    // 2.1.6 删掉 blob 之后这里把 null 也当 legacy，于是 180 KiB 的镜像（8359 业务 164,840 B）
    // 在选包那一刻就被判"超过 131,072 B"而拒绝，而上传前才做的 0x2E 探测永远没机会跑。
    if (protocol === 'legacy') return LEGACY_MAX;   // the 13-byte protocol's own ceiling
    // CAPS 的 limits.slot 就是这台设备的固件槽上限（§3.2），0 = 它不收固件（另走救援镜像）。
    const slot = capsHandle ? Number(capsHandle.limits.slot) : NaN;
    if (Number.isFinite(slot) && slot > 0) return slot;
    return null;                                     // 未知：由价签在 0x20 处判（A0 09 = 太大）
  }

  /* limits.slot === 0：这张镜像不能收固件。§3.3 明说 0 = 不支持，§6 要求页签直接说
   * "要经救援镜像升级"并隐藏上传 —— 不再有"未知协议就当 128 KiB"那种死锁。 */
  function slotUnsupported() {
    return !pkg?.rfw && !!capsHandle && Number(capsHandle.limits.slot) === 0;
  }


  function objPath() {
    return protocol === 'obj';
  }

  /* 问一次标签说的是哪套线格式。0x2E 是两台新固件共同的探测（绝不用 0x01：它在 8250 是版本查询、
   * 在 8359 是回显）。答 AE 就是统一对象协议——6 B 是完整 HELLO，2 B 的 AE 01 是 8250 的 R（它没有
   * kind 1/2/3，但 kind 0 一样用 0x20/0x21/0x22）。不答就按旧标签处理：有 blob 服务走 blob，否则 13 B 帧。 */
  async function probeProtocol() {
    if (protocol) return protocol;
    try {
      const hello = await ble.command([0x2e], (packet) => packet[0] === 0xae && packet.length >= 2, 4000, 'HELLO');
      protocol = 'obj';
      objEndWithKeyId = hello.length >= 6;
    } catch (e) {
      protocol = 'legacy';    // no HELLO: an image that only knows the 13-byte BEGIN
    }
    return protocol;
  }

  function legacyOverflow() {
    return !!pkg && !pkg.rfw && protocol === 'legacy' && pkg.len > LEGACY_MAX;
  }

  function slotOverflow() {
    const limit = capacityNow();
    return !!pkg && limit != null && pkg.len > limit;
  }


  /* 反降级/目标匹配由价签在首擦前判定（CAPS 声明 + 包内 product/type/layout），页面不再拿 0x23
   * 的 seq_active 自己猜。null = 未知：不显示「可以升级」这种结论。 */
  function acceptable() {
    return null;
  }

  function sync() {
    const isConnected = connected();
    const hasDevice = !!link?.hasDevice;
    const blocked = !!link?.busy || uploading;
    const noSlot = slotUnsupported();
    $('otaRead').disabled = !hasDevice || blocked;
    $('otaSelftest').disabled = !hasDevice || blocked;
    $('otaAbort').disabled = !hasDevice || blocked;
    $('otaVerify').disabled = !pkg || uploading || verifying;
    $('otaFile').disabled = uploading || verifying;
    $('otaUpload').disabled = !hasDevice || !pkg?.verified || blocked || acceptable() === false ||
      legacyOverflow() || slotOverflow() || noSlot;
    // §6：limits.slot == 0 就没有“上传”这个动作可做，按钮不该在那儿引诱人点。
    $('otaUpload').hidden = noSlot;
    const label = link?.name || '';
    $('otaLinkBadge').textContent = !hasDevice ? '未连接' : label + (isConnected ? ' · 传输中' : ' · 未连接');
    $('otaLinkBadge').classList.toggle('ble-connected', isConnected);
    $('otaProgress').hidden = !uploading && !$('otaProgress').value;
    // 能不能连价签由传输层回答（直连版看 HTTPS + Web Bluetooth，网关版恒可用），
    // 这里只负责把原因显示出来。
    const blockedBy = ble.unavailableReason ? ble.unavailableReason() : null;
    const hint = pkg?.rfw && hasDevice
      ? '8250 由网关进入救援镜像、传输并确认重启。提交后可关页，回来可查升级结果。'
      : noSlot
      ? '这台设备的 CAPS 报告 limits.slot = 0：它不收固件，必须先经它的救援镜像（R）升级，这个页面不上传。'
      : blockedBy
        ? blockedBy
        : !hasDevice
          ? '先在右上角选价签；读状态和下发时临时连接、结束断开。'
          : !pkg
            ? (jobs ? '选择 8250 的 .rfw 或 8359 的 .eslfw 固件包。' : '选择 .eslfw 固件包。')
            : pkg.verified
              ? (legacyOverflow()
                ? '这个包 ' + pkg.len.toLocaleString() + ' B，旧协议（0x20 帧）最多 128 KiB；换 180 KiB 契约标签走 blob 通道。'
                : slotOverflow()
                  ? '镜像 ' + pkg.len.toLocaleString() + ' B 超过这台标签的槽容量 ' +
                    capacityNow().toLocaleString() + ' B。'
                    : '签名校验通过，可以下发；目标/版本由价签按 CAPS 在首擦前复核。')
              : '固件包还没通过校验，不能下发。';
    $('otaSupport').hidden = !hint;
    $('otaSupport').textContent = hint;
  }

  // 应用状态（§3.4）。和 ota-blob.js 同一张表；页面不允许把 STAGED/APPLYING 说成安装成功。
  const APP_TEXT = {
    0: '结果未知（UNKNOWN）', 1: '已暂存（STAGED）', 2: '安装中（APPLYING）',
    3: '安装成功（ACTIVE）', 4: '失败（FAILED）', 5: '已回滚（ROLLED_BACK）',
    6: '已被替换（SUPERSEDED）',
  };

  function renderStatus() {
    if (!ota || ota.appState === undefined) {
      $('otaState').innerHTML = '<div><span>对象状态</span><b>还没有可查的对象 ID</b></div>' +
        '<div><span>怎么查</span><b>上传一次固件包后按原 ID 查 0x63</b></div>';
      return;
    }
    const cls = ota.appState === 3 ? 'good' : ota.appState === 4 ? 'bad' : 'warn';
    $('otaState').innerHTML =
      '<div><span>对象</span><b>kind ' + ota.kind + ' · target ' + ota.target + '</b></div>' +
      '<div><span>object ID</span><b class="mono">' + esc(ota.object_id || '') + '</b></div>' +
      '<div><span>应用状态</span><b class="' + cls + '">' +
        esc(APP_TEXT[ota.appState] || ('状态 ' + ota.appState)) + '</b></div>' +
      '<div><span>标签 rc</span><b>' + esc(ota.rcName || 'OK') + '</b></div>';
  }

  function capacityLine() {
    if (capsHandle) {
      const slot = Number(capsHandle.limits.slot);
      if (slot === 0) return 'CAPS limits.slot = 0 · 这台镜像不收固件，要经救援镜像（R）';
      return 'CAPS 槽 ' + slot.toLocaleString() + ' B · 对象协议';
    }
    if (protocol === 'obj') return '统一对象协议 · 槽上限由价签在首擦前判';
    const limit = capacityNow();
    if (limit == null) return '槽容量待连接后读取';
    return '槽 ' + limit.toLocaleString() + ' B · 13 字节 0x20 帧';
  }

  function renderPkg() {
    if (!pkg) {
      $('otaPkg').innerHTML = '<div><span>固件包</span><b>尚未选择</b></div>';
      return;
    }
    const v = pkg.verification;
    const checks = v
      ? (v.crcOk ? '✓' : '✗') + ' CRC32 · ' + (v.shaOk == null ? '待价签回读' : v.shaOk ? '✓' : '✗') + ' SHA-256 · ' +
        (v.sigOk ? '✓' : '✗') + ' ECDSA'
      : '待校验';
    $('otaPkg').innerHTML =
      '<div><span>文件</span><b>' + esc(pkg.fileName || '') + ' · ' + pkg.total + ' B</b></div>' +
      '<div><span>包头</span><b>v' + pkg.ver + ' · ' + pkg.header.length + ' B · META ' +
        pkg.metaLen + ' B</b></div>' +
      (pkg.product != null ? '<div><span>目标</span><b>' + esc(pkg.productName || '') +
        ' · type ' + pkg.imageType + ' · layout ' + pkg.layout + '</b></div>' : '') +
      '<div><span>镜像</span><b>' + pkg.len + ' B · CRC32 ' + hex32(pkg.crc) + '</b></div>' +
      (pkg.resourceVersion ? '<div><span>资源包</span><b>v' + pkg.resourceVersion +
        ' · ' + pkg.resource.length + ' B</b></div>' : '') +
      '<div><span>序号</span><b>seq ' + pkg.seq + ' · key id ' + pkg.keyId + '</b></div>' +
      '<div><span>这台标签</span><b class="' + (slotOverflow() ? 'bad' : '') + '">' +
        capacityLine() + '</b></div>' +
      '<div><span>SHA-256</span><b class="mono">' + core.hex(pkg.sha) + '</b></div>' +
      '<div><span>校验</span><b class="' + (v ? (v.ok ? 'good' : 'bad') : '') + '">' + checks + '</b></div>';
  }

  // §3.4 的对象状态查询：0x63 帧走同一条通知通道，网关页和直连站是同一条路径。
  // 直连站和网关页是同一条路径：在通知通道上发 18 B 的 0x63/00 帧。
  async function objectState(kind, target, oidHex) {
    const id = core.hexToBytes(oidHex);
    if (id.length !== 12) throw new Error('object ID 必须是 24 个十六进制字符');
    const rid = (Math.random() * 65536) | 0;
    const request = [0x63, 0, rid & 255, (rid >>> 8) & 255, kind, target, ...id];
    const p = await ble.command(request, (packet) => packet[0] === 0xe3 &&
      packet[2] === (rid & 255) && packet[3] === ((rid >>> 8) & 255) && packet.length >= 20,
    6000, '读取对象状态');
    const appState = p[7];
    return {
      kind: p[5], target: p[6], object_id: core.hex(p.subarray(8, 20)),
      appState, appText: APP_TEXT[appState] || ('状态 ' + appState),
      rc: p[4], rcName: p[4] === 0 ? 'OK' : ('rc ' + p[4]),
    };
  }

  async function readStatus() {
    if (!connected()) throw new Error('BLE 未连接');
    if (!lastObject) {
      status('本版按对象 ID 查状态（0x63）。先上传一次固件包，页面会记住对象 ID。', 'warn');
      log('没有可查的对象 ID：0x23 的全局状态读取已移除。');
      return null;
    }
    const st = await objectState(lastObject.kind, lastObject.target, lastObject.oid);
    ota = st;
    renderStatus();
    sync();
    log('对象 ' + st.object_id + '：' + (st.appText || ('状态 ' + st.appState)));
    return st;
  }

  async function selfTest() {
    const p = await ble.command([0x2f], (packet) => packet[0] === 0xa6 && packet.length >= 12, 12000, '验签自检');
    const mask = p[1];
    const ms = (p[2] << 8) | p[3];
    const hash8 = core.hex(p.subarray(4, 12));
    const healthy = (mask & 0x0f) === 0x0f;
    log('验签自检 mask 0x' + mask.toString(16) + ' · ' + ms + ' ms · sha256("abc")[0..7]=' + hash8 +
      (healthy ? ' ✓' : ' ✗'));
    if (!healthy) throw new Error('价签验签自检未通过，先不要升级');
    status('验签自检通过。', 'good');
  }

  async function abortTransfer() {
    const p = await ble.command([0x24], (packet) => packet[0] === 0xa4 && packet.length >= 2, 6000, '放弃 OTA 传输');
    if (p[1]) throw new Error('放弃失败：' + errorText(p[1]));
    log('已放弃未完成的 OTA 传输。');
    await readStatus();
  }

  async function loadFile(file) {
    if (!file) return;
    pkg = null;
    renderPkg();
    sync();
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      // 先按 180 KiB 宽上限解析（还不知道标签槽容量），再用已知容量复核。
      pkg = jobs && core.hex(buf.subarray(0, 4)) === '52465731'
        ? jobs.parse(buf) : core.parsePackage(buf, { max: core.MAX_IMAGE });
      pkg.fileName = file.name;
      pkg.verification = null;
      pkg.verified = false;
      const limit = capacityNow();
      if (limit != null && pkg.len > limit) {
        throw new Error('镜像 ' + pkg.len + ' B 超过这台标签的槽容量 ' + limit + ' B');
      }
      renderPkg();
      log('已读取 ' + file.name + '：镜像 ' + pkg.len + ' B，seq ' + pkg.seq + '，key id ' + pkg.keyId);
      await verifyPkg();
    } catch (error) {
      pkg = null;
      status('读取固件包失败：' + error.message, 'bad');
      log('读取失败：' + error.message);
      renderPkg();
      sync();
    }
  }

  async function verifyPkg() {
    if (!pkg || verifying) return;
    verifying = true;
    status('正在校验 CRC32、SHA-256 和 ECDSA 签名…');
    renderPkg();
    sync();
    try {
      const result = await verifyPackage(pkg);
      if (pkg.rfw) pkg.keyId = result.keyId;
      pkg.verification = result;
      pkg.verified = result.ok;
      renderPkg();
      if (!result.ok) {
        const failed = [!result.crcOk && 'CRC32', result.shaOk === false && 'SHA-256', !result.sigOk && 'ECDSA']
          .filter(Boolean).join('、');
        throw new Error('校验失败：' + failed);
      }
      log('验签通过：CRC32 ' + hex32(result.crc) + ' · SHA-256 ' + core.hex(result.sha).slice(0, 16) + '…');
      status('固件包校验通过。', 'good');
      renderPkg();
    } catch (error) {
      status(error.message, 'bad');
      log('校验失败：' + error.message);
    } finally {
      verifying = false;
      sync();
    }
  }

  function stageText(name) {
    if (name === '检查') return '检查：读取 CAPS（total_max / meta_max / flags）并打开 blob 会话…';
    if (name === '传输') return '传输：准备发送镜像…';
    if (name === '校验/暂存') return '校验/暂存：价签正在回读 Flash、验签并记录候选…';
    if (name === '上传完成') return '已上传：数据与提交都已确认，接下来按 CAPS 决定是否 APPLY…';
    if (name === '请求安装') return '安装中：已发 OBJECT_APPLY（0x63/01），等价签受理…';
    if (name === '重连') return '重连：价签可能在重启，重新连接后按原 object ID 查状态…';
    if (name === '已暂存') return '已暂存（STAGED）：候选已验签，尚未安装…';
    if (name === '安装中') return '安装中（APPLYING）：价签正在切槽/试启动…';
    if (name === '已回滚') return '已回滚（ROLLED_BACK）：价签回到了可运行的旧镜像。';
    if (name === '结果未知') return '结果未知（UNKNOWN）：证据不足，稍后用原 ID 再查。';
    return name;
  }

  async function upload() {
    if (!pkg?.verified) throw new Error('固件包还没通过校验');
    if (!connected()) throw new Error('BLE 未连接');
    if (slotUnsupported()) {
      throw new Error('这台设备的 CAPS 报告 limits.slot = 0：它不收固件，必须先经它的救援镜像（R）升级。');
    }
    const limit = capacityNow();
    if (limit != null && pkg.len > limit) {
      throw new Error('镜像 ' + pkg.len + ' B 超过这台标签的槽容量 ' + limit + ' B');
    }
    if (legacyOverflow()) {
      throw new Error('这台标签只有旧协议（0x20 帧），最多 ' + LEGACY_MAX + ' B；这个包 ' + pkg.len + ' B');
    }
    // 不要再检查 link?.busy：upload 是通过 withTag → ble.session 进来的，会话自己已经把
    // busy 置真，这里再看一定是「忙」，下发永远走不出去。真正的并发保护在 guard() 里。
    uploading = true;
    ble.setBusy(true);
    $('otaProgress').hidden = false;
    $('otaProgress').max = pkg.body.length;
    $('otaProgress').value = 0;
    sync();
    try {
      const proto = await probeProtocol();
      log('传输：' + (proto === 'obj' ? '统一对象协议（kind 0）'
        : proto === 'blob' ? 'Blob v1 契约' : '旧 0x20 帧') + '，' + pkg.len + ' B，seq ' + pkg.seq);
      if (proto === 'obj') return await uploadObject();
      return await uploadLegacy();
    } finally {
      uploading = false;
      ble.setBusy(false);
      sync();
    }
  }

  // 180 KiB 契约标签：网关中转 blob v1，页面只发 HTTP。步骤和判据都在 c3/ota-blob.js。

  // 统一对象协议（2026-12-04 之后的四个镜像）：0x20 kind 0 / 0x21 带偏移 / 0x22 sha+sig。
  // 帧和循环都在 ota-core.js（无 DOM，Node 可测），这里只把进度和结论翻译成页面语言。
  async function uploadObject() {
    const startedAt = performance.now();
    const result = await core.objPush(ble, pkg, {
      endWithKeyId: objEndWithKeyId,
      legacyBlock: objEndWithKeyId === false,
      log: (line) => log(line),
      stage: (name) => {
        status(name === '检查' ? '检查：建立对象会话（0x20 kind 0）…'
          : name === '校验/暂存' ? '校验/暂存：价签正在回读 Flash、验签（约 10–20 秒）…'
            : name + '…', name === '校验/暂存' ? 'warn' : '');
      },
      progress: (sent, total) => {
        $('otaProgress').value = sent;
        const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000);
        status('正在写入 ' + sent.toLocaleString() + ' / ' + total.toLocaleString() + ' B（' +
          (100 * sent / total).toFixed(1) + '%）· ' + (sent / 1024 / elapsed).toFixed(1) + ' KB/s');
      },
    });
    $('otaProgress').value = pkg.body.length;
    const line = '已安装：价签接受并校验通过（' + (result.verified ? 'verified=1' : 'verified 未回报') +
      '），正在切槽并重启；约 10 秒后重连，HELLO 的 feature 字节会变。';
    status(line, 'good');
    log(line);
    forgetCaps();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return result;
  }

  async function uploadLegacy() {
    let off = 0;
    let notifyError = null;
    const body = pkg.body;
    if (pkg.resource.length || pkg.len > LEGACY_MAX) {
      // 0x23 的全局状态读取已移除；这里只能尽力做一次 0x63 预检，读不到就交给价签在首擦前复核。
      let state = null;
      try { state = await readStatus(); } catch (e) { log('旧协议预检跳过：' + e.message); }
      if (state) {
        if (pkg.resource.length && state.appState === undefined)
          throw new Error('价签需要先升级纯固件，再升级含 RPK1 的固件包');
      } else {
        log('没有对象 ID，跳过旧协议预检；价签会在首擦前复核目标与长度。');
      }
    }
    const stopNotify = ble.onNotify((packet) => {
      if (packet[0] === 0x8f) notifyError = new Error('价签在数据阶段报错：' + errorText(packet[1]));
      else if (packet[0] === 0xa1) {
        // Progress notifications are advisory; Flash writes can lag the ATT ack.
      }
    });

    try {
      const mtu = await ble.queryMtu();
      if (mtu < 101) throw new Error('当前 ATT MTU 为 ' + mtu + '，0x22 的 98 B 帧需要至少 101，请换设备或靠近价签');
      log('ATT MTU ' + mtu + '，开始 OTA：' + pkg.len + ' B，seq ' + pkg.seq);

      const begin = [0x20, ...u32le(pkg.len), ...u32le(pkg.crc), ...u32le(pkg.seq)];
      if (pkg.resource.length) begin.push(...u32le(pkg.resource.length));
      const a0 = await ble.command(begin, (p) => p[0] === 0xa0 && p.length >= 8, 40000, 'OTA 开始');
      if (a0[1]) throw new Error('价签拒绝开始：' + errorText(a0[1]));
      const eraseMs = (a0[2] << 8) | a0[3];
      off = le32(a0, 4);
      if (off > body.length || (pkg.resource.length && off))
        throw new Error('价签报告的续传位置无效');
      $('otaProgress').value = off;
      log('0x20 已接受：擦除 ' + eraseMs + ' ms' + (off ? '，从 ' + off + ' B 续传' : '，从 0 开始'));

      const chunkSize = Math.min(243, mtu - 4);
      const startedAt = performance.now();
      let nextYield = 0;
      while (off < body.length) {
        if (notifyError) throw notifyError;
        const count = Math.min(chunkSize, body.length - off);
        const packet = new Uint8Array(count + 1);
        packet[0] = 0x21;
        packet.set(body.subarray(off, off + count), 1);
        await ble.writeWithResponse(packet);
        off += count;
        $('otaProgress').value = off;
        if (off >= nextYield) {
          const elapsed = Math.max(0.001, (performance.now() - startedAt) / 1000);
          status('正在写入 ' + off.toLocaleString() + ' / ' + body.length.toLocaleString() + ' B（' +
            (100 * off / body.length).toFixed(1) + '%）· ' + (off / 1024 / elapsed).toFixed(1) + ' KB/s');
          nextYield = off + Math.max(2048, chunkSize * 8);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
      if (notifyError) throw notifyError;
      log('数据写完，价签正在回读 Flash、算 SHA-256 并验签（约 10–15 秒）…');
      status('校验/安装：数据已发完，等待价签回读和验签…', 'warn');

      const finish = new Uint8Array(1 + 32 + 64 + 1);
      finish[0] = 0x22;
      finish.set(pkg.sha, 1);
      finish.set(pkg.sig, 33);
      finish[97] = pkg.keyId;
      const a2 = await ble.command(finish, (p) => p[0] === 0xa2 && p.length >= 4, 120000, 'OTA 验签');
      if (a2[1]) throw new Error('价签验签失败：' + errorText(a2[1]));
      $('otaProgress').value = body.length;
      log('0xA2 rc=0：价签已接受固件，正在切换槽并重启。');
      status('已通过价签验签，价签将在约 1 秒后重启。', 'good');
      forgetCaps();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      status('等待重启：约 10 秒后重新连接，再读取 OTA 状态确认 seq_active。', 'warn');
      log('重新连接后确认“在跑槽”的 seq 已变成 ' + pkg.seq +
        (pkg.resourceVersion ? '，资源包显示 v' + pkg.resourceVersion : '') + '。');
    } finally {
      stopNotify();
    }
  }

  /* A freshly installed image is the one moment the capability document is guaranteed to be out of
   * date: cards, ops, limits and fonts all live inside it. Drop this browser's copy *and* ask the
   * gateway to re-read the tag once it has had time to reboot, so the card picker of a reflashed
   * device stops showing the previous image's cards. Failing that read is harmless - the old copy is
   * gone either way and the next selection tries again. */
  function forgetCaps() {
    const caps = window.INK_CAPS;
    const addr = capsAddr || (link && link.tagKey) || '';
    if (!caps || !addr || !caps.forget) return;
    caps.forget(addr);
    setTimeout(() => {
      if (document.hidden) return;   // a backgrounded tab can try on its next selection
      caps.for(addr, { refresh: true }).catch(() => null);
    }, 15000);
  }

  function guard(action) {
    return async () => {
      if (uploading || verifying || link?.busy) return;
      try {
        status('');
        await action();
      } catch (error) {
        const message = String((error && error.message) || error || '未知错误');
        status(message, 'bad');
        log('错误：' + message);
      } finally {
        renderPkg();
        sync();
      }
    };
  }

  const withTag = (action) => guard(() => ble.session(action, (message) => {
    status(message, 'bad');
    log('错误：' + message);
  }));
  const STAGE_TEXT = {
    queued: '等待网关', connect: '正在连接价签', wait_rescue: '等待救援镜像广播',
    begin: '准备写入槽位', transfer: '正在接收镜像', verify: '价签正在回读并验签',
    wait_boot: '等待重启并确认镜像', done: '已确认业务固件启动', failed: '升级失败',
  };

  function showJob(job) {
    $('otaProgress').max = job.len;
    $('otaProgress').value = job.offset;
    $('otaProgress').hidden = false;
    const extra = job.stage === 'transfer' ? `（${job.offset} / ${job.len} B）` : '';
    const resume = job.stage === 'transfer' && !uploading ? '。选择同一固件包可继续上传。' : '';
    status(`任务 ${job.id} · seq ${job.seq} · ${STAGE_TEXT[job.stage] || job.stage}${extra}${resume}` +
      (job.error ? ' · ' + job.error : ''), job.stage === 'failed' ? 'bad' : job.stage === 'done' ? 'good' : '');
  }

  async function refreshJob() {
    const addr = link?.tagKey;
    if (!jobs || !addr || uploading || verifying || (pkg && !pkg.rfw)) return false;
    const job = await jobs.latest(addr);
    if (!job || link?.tagKey !== addr || uploading || verifying) return false;
    showJob(job);
    return true;
  }

  const readTagStatus = withTag(readStatus);
  $('otaRead').addEventListener('click', guard(async () => {
    if (!await refreshJob() && !pkg?.rfw) await readTagStatus();
  }));
  $('otaSelftest').addEventListener('click', withTag(selfTest));
  $('otaAbort').addEventListener('click', withTag(abortTransfer));
  $('otaVerify').addEventListener('click', guard(verifyPkg));
  const uploadTag = withTag(upload);
  const uploadJob = guard(async () => {
    const target = ble.selectedDevice();
    if (!pkg?.verified || !target) return;
    uploading = true;
    ble.setBusy(true);
    try {
      const result = await jobs.upload(pkg, target, showJob);
      log(`任务 ${result.id} · 已确认启动 · ${(result.total_ms / 1000).toFixed(1)} 秒`);
      forgetCaps();
    } finally {
      uploading = false;
      ble.setBusy(false);
    }
  });
  $('otaUpload').addEventListener('click', () => pkg?.rfw ? uploadJob() : uploadTag());
  if (jobs) {
    $('otaFile').accept += ',.rfw';
    setInterval(() => {
      if (!document.hidden && $('tabOta').getAttribute('aria-selected') === 'true')
        void refreshJob().catch(() => {});
    }, 2500);
  }
  $('otaFile').addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (file) void loadFile(file);
  });

  let protoKey = null;   // the tag the protocol probe belongs to
  let lastTagKey = '';

  /* CAPS/1 for the selected tag (§3/§6): the slot ceiling, and whether this image takes firmware at
   * all. Shared with the image/cards tabs through INK_CAPS's per-address cache. */
  async function syncCaps(state) {
    const addr = state && state.hasDevice ? state.tagKey || '' : '';
    if (!addr) {
      capsAddr = '';
      capsHandle = null;
      renderPkg();
      sync();
      return;
    }
    if (addr === capsAddr) return;
    capsAddr = addr;
    capsHandle = null;
    const handle = window.INK_CAPS ? await window.INK_CAPS.for(addr).catch(() => null) : null;
    if (addr !== capsAddr) return;
    capsHandle = handle;
    renderPkg();
    sync();
  }

  ble.subscribe((state) => {
    link = state;
    void syncCaps(state);
    // 槽容量属于某一枚标签：换了标签就清掉，不能把上一台的 180 KiB 当成这一台的。
    // One wire format per link: a different tag means the 0x2E probe runs again.
    if ((state.tagKey || '') !== protoKey) {
      protoKey = state.tagKey || '';
      protocol = null;
    }
    // Sessions disconnect after every operation. Invalidate cached tag status only when the
    // selected tag actually changed, not on the normal post-transfer disconnect.
    if (state.tagKey && state.tagKey !== lastTagKey && ota) {
      lastTagKey = state.tagKey;
      ota = null;
      renderStatus();
    } else if (state.tagKey) {
      lastTagKey = state.tagKey;
    }
    renderPkg();
    sync();
  });
  window.addEventListener('ink:tab', (event) => {
    if (event.detail?.tab === 'ota') {
      renderPkg();
      sync();
      void refreshJob().catch(() => {});
    }
  });
  /* Slot ceiling and package limits come from CAPS; a background read that changes them must reach
   * the button, not just the next selection. */
  if (window.INK_CAPS && window.INK_CAPS.subscribe) {
    window.INK_CAPS.subscribe((event) => {
      if (!event || !event.handle || !capsAddr || event.addr !== capsAddr) return;
      capsHandle = event.handle;
      renderPkg();
      sync();
    });
  }

  renderStatus();
  renderPkg();
  sync();
  log('就绪。先在右上角选价签，再选择 .eslfw 固件包。');
})();
