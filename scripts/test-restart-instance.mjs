// restart.bat 的本實例識別迴歸：鎖 PID 必須是入口屬於本倉庫的 node + src/bridge.js；
// 其他倉庫的同名腳本與守護窗口不得結束。純函數測試，不啟動/結束任何真實進程。
import assert from 'node:assert/strict';
import {
  isBridgeCommandLine,
  isBridgeProcess,
  isGuardProcess,
  planStop,
  parseNetstatListenerPid
} from './stop-bridge-instance.mjs';

let failures = 0;
function test(name, run) {
  try {
    run();
    console.log('PASS', name);
  } catch (error) {
    failures++;
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}

const proc = (pid, name, commandLine, parentPid = 4) => ({ pid, parentPid, name, commandLine });
const bridgeCmd = 'node.exe src/bridge.js';

test('識別 bridge.js 入口，不把參數中的同名文本當成入口', () => {
  assert.equal(isBridgeCommandLine('"C:\\Program Files\\nodejs\\node.exe" src/bridge.js'), true);
  assert.equal(isBridgeCommandLine('node "C:\\repo with space\\src\\bridge.js"'), true);
  assert.equal(isBridgeCommandLine('node other.js --config bridge.js'), false);
  assert.equal(isBridgeCommandLine('node my-bridge.js'), false);
});

test('bridge 進程必須是 node 且使用可證明歸屬的絕對入口', () => {
  assert.equal(isBridgeProcess(proc(10, 'node.exe', 'node src/bridge.js')), false);
  assert.equal(isBridgeProcess(proc(10, 'node.exe', 'node other.js')), false);
  assert.equal(isBridgeProcess(proc(10, 'python.exe', 'python bridge.js')), false);
  assert.equal(isBridgeProcess(null), false);
});

test('守護窗口只認 start.bat，歸屬校驗時要求絕對路徑', () => {
  assert.equal(isGuardProcess(proc(20, 'cmd.exe', 'cmd /c start.bat')), true);
  assert.equal(isGuardProcess(proc(20, 'cmd.exe', 'cmd /c "C:\\repo\\start.bat"')), true);
  assert.equal(isGuardProcess(proc(20, 'cmd.exe', 'cmd /c start.bat'), 'C:\\repo'), false);
  assert.equal(isGuardProcess(proc(20, 'cmd.exe', 'cmd /c restart.bat')), false);
  assert.equal(isGuardProcess(proc(20, 'pwsh.exe', 'start.bat')), false);
});

test('鎖 PID 驗證通過 + 端口屬於同一 PID → 停止守護進程樹', () => {
  const plan = planStop({
    root: 'C:\\repo',
    port: 3100,
    lockPid: 100,
    listenerPid: 100,
    processes: [
      proc(50, 'cmd.exe', 'cmd /c C:\\repo\\start.bat'),
      proc(100, 'node.exe', 'node C:\\repo\\src\\bridge.js', 50)
    ]
  });
  assert.equal(plan.action, 'stop');
  assert.equal(plan.bridgePid, 100);
  assert.equal(plan.guardPid, 50);
  assert.equal(plan.killPid, 50, '應連守護窗口一起結束，避免它 5 秒後把舊實例拉起來');
});

test('鎖 PID 驗證通過但父進程不是守護窗口 → 只停止 node 本身', () => {
  const plan = planStop({
    root: 'C:\\repo', port: 3100, lockPid: 100, listenerPid: 100,
    processes: [proc(100, 'node.exe', 'node C:\\repo\\src\\bridge.js', 777)]
  });
  assert.equal(plan.action, 'stop');
  assert.equal(plan.guardPid, null);
  assert.equal(plan.killPid, 100);
});

test('父進程是其他倉庫的 start.bat → 不把該守護窗口算入進程樹', () => {
  const plan = planStop({
    root: 'C:\\repo',
    port: 3100, lockPid: 100, listenerPid: 100,
    processes: [
      proc(50, 'cmd.exe', 'cmd /c C:\\other\\start.bat'),
      proc(100, 'node.exe', 'node C:\\repo\\src\\bridge.js', 50)
    ]
  });
  assert.equal(plan.action, 'stop');
  assert.equal(plan.guardPid, null);
  assert.equal(plan.killPid, 100);
});

test('鎖 PID 與端口屬於其他倉庫的 bridge.js → 拒絕結束進程樹', () => {
  const plan = planStop({
    root: 'C:\\repo',
    port: 3100, lockPid: 100, listenerPid: 100,
    processes: [
      proc(50, 'cmd.exe', 'cmd /c C:\\other\\start.bat'),
      proc(100, 'node.exe', 'node C:\\other\\bridge.js', 50)
    ]
  });
  assert.equal(plan.action, 'abort');
  assert.equal(plan.bridgePid, undefined);
});

test('bridge 入口必須是當前倉庫的絕對路徑，相對入口無法證明歸屬', () => {
  assert.equal(isBridgeProcess(proc(10, 'node.exe', 'node src/bridge.js'), 'C:\\repo'), false);
  assert.equal(isBridgeProcess(proc(10, 'node.exe', 'node C:\\repo\\src\\bridge.js'), 'C:\\repo'), true);
  assert.equal(isBridgeProcess(proc(10, 'node.exe', 'node C:\\other\\bridge.js'), 'C:\\repo'), false);
  assert.equal(isBridgeProcess(proc(10, 'node.exe', 'node C:\\repo-other\\src\\bridge.js'), 'C:\\repo'), false);
});

test('相對 bridge/start 命令即使鎖 PID 與端口一致也拒絕停止', () => {
  const plan = planStop({
    root: 'C:\\repo', port: 3100, lockPid: 100, listenerPid: 100,
    processes: [
      proc(50, 'cmd.exe', 'cmd /c start.bat'),
      proc(100, 'node.exe', 'node src/bridge.js', 50)
    ]
  });
  assert.equal(plan.action, 'abort');
  assert.equal(plan.bridgePid, undefined);
});

test('鎖 PID 是別的程序（PID 被回收）→ 只清理鎖，不殺進程', () => {
  const plan = planStop({
    port: 3100, lockPid: 100, listenerPid: null,
    processes: [proc(100, 'chrome.exe', 'chrome.exe')]
  });
  assert.equal(plan.action, 'cleanup');
  assert.equal(plan.bridgePid, undefined);
});

test('鎖 PID 已不存在且沒有守護窗口 → 只清理鎖', () => {
  const plan = planStop({ port: 3100, lockPid: 100, listenerPid: null, processes: [] });
  assert.equal(plan.action, 'cleanup');
});

test('鎖已失效但仍檢測到 start.bat 守護窗口 → 中止（不能併發拉起第二個實例）', () => {
  const plan = planStop({
    port: 3100, lockPid: 100, listenerPid: null,
    processes: [proc(50, 'cmd.exe', 'cmd /c start.bat')]
  });
  assert.equal(plan.action, 'abort');
  assert.match(plan.reason, /守護窗口/);
});

test('端口被“非鎖 PID”監聽 → 拒絕結束任何進程', () => {
  const plan = planStop({
    port: 3100, lockPid: 100, listenerPid: 200,
    processes: [
      proc(100, 'node.exe', 'node src/bridge.js'),
      proc(200, 'node.exe', 'node C:\\other\\bridge.js')
    ]
  });
  assert.equal(plan.action, 'abort');
  assert.match(plan.reason, /3100/);
});

test('沒有鎖但端口有監聽 → 拒絕（可能鎖被刪/別的程序佔用）', () => {
  const plan = planStop({
    port: 3100, lockPid: null, listenerPid: 200,
    processes: [proc(200, 'node.exe', 'node C:\\other\\bridge.js')]
  });
  assert.equal(plan.action, 'abort');
});

test('鎖 PID 未驗證但端口恰好也是它 → 仍拒絕（不能只憑 PID 數字）', () => {
  const plan = planStop({
    port: 3100, lockPid: 100, listenerPid: 100,
    processes: [proc(100, 'node.exe', 'node other.js')]
  });
  assert.equal(plan.action, 'abort');
});

test('無鎖、無端口、無進程 → 什麼都不做', () => {
  assert.equal(planStop({ port: 3100 }).action, 'none');
});

test('解析 netstat 的 LISTENING PID（IPv4/IPv6）', () => {
  const out = [
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       1111',
    '  TCP    127.0.0.1:3100         0.0.0.0:0              LISTENING       2222',
    '  TCP    [::]:3100              [::]:0                 LISTENING       2222',
    '  TCP    127.0.0.1:3100         127.0.0.1:50000        ESTABLISHED     3333'
  ].join('\r\n');
  assert.equal(parseNetstatListenerPid(out, 3100), 2222);
  assert.equal(parseNetstatListenerPid(out, 3101), null);
});

console.log(failures === 0 ? '\n✅ restart.bat 本實例識別迴歸通過' : `\n❌ ${failures} 項失敗`);
process.exitCode = failures === 0 ? 0 : 1;
