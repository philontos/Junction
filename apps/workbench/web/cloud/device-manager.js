import { installationView } from './install-progress.js';
import { devicePath, forgetLocalDevice, legacyLocalWorkspaceEnabled, configureDeviceLink, preferredDevice } from './device-routing.js';
import { discoverLocalDevice } from './local-discovery.js';
import { reconcileChildren } from '../js/core/keyed-list.js';
import { withContext } from './context-link.js';
import { releaseLabel, releaseView } from './release-view.js';

// Account changes stay on the authenticated cloud origin. Local workbenches
// open this dialog in a separate cloud tab, leaving their PTY session mounted.
export function createDeviceManager(user, { onDevices, onEnter, getReference } = {}) {
  const dialog = document.createElement('dialog'); dialog.className = 'device-manager';
  dialog.setAttribute('aria-labelledby', 'device-manager-title');
  dialog.innerHTML = `
    <section id="workspace">
      <div class="heading"><div><h2 id="device-manager-title">设备</h2><p>连接与管理你的工作设备</p></div><button id="install" class="primary"><span class="j-icon" data-icon="plus" aria-hidden="true"></span> 连接这台电脑</button><button id="manager-close" class="sec" aria-label="关闭设备管理"><span class="j-icon" data-icon="close" aria-hidden="true"></span></button></div>
      <div id="devices" class="devices"><div class="portal-section-loading" role="status"><span class="spinner" aria-hidden="true"></span><span>读取设备…</span></div></div>
      <div class="release-summary"><span id="latest-release" role="status">正在检查版本…</span><button id="check-release" class="text" type="button">检查更新</button></div>
      <p id="local-detection" class="note" role="status" hidden>本机识别被浏览器阻止，请允许访问本地网络后重试。<button id="retry-local" class="text" type="button">重新识别</button></p>
      <section id="setup" class="setup" hidden>
        <div class="setup-heading"><h2 id="setup-title">连接这台电脑</h2><button id="close-setup" class="text" aria-label="关闭安装面板">关闭</button></div>
        <p id="setup-help">在本机终端执行一次。自动检测并安装缺失的 Node.js、Git、tmux 等工具，每一步验证通过后继续。</p>
        <p id="setup-version" class="note" hidden></p>
        <div class="command"><code id="command"></code><button id="copy">复制命令</button></div>
        <div class="setup-status" role="status"><span class="dot waiting"></span><span id="setup-status">等待执行安装命令</span></div>
        <progress id="setup-progress" max="6" value="0" aria-label="安装进度" hidden></progress>
        <p id="setup-detail" class="note">请在 10 分钟内开始；开始后可在 24 小时内继续。</p>
        <div class="setup-actions"><button id="keep-binding" class="sec" type="button" hidden>保留原账号</button><button id="switch-binding" class="primary" type="button" hidden>切换到当前账号</button><button id="retry-install" class="sec" type="button" hidden>重新生成命令</button><a data-theme-link id="setup-enter" class="enter j-icon-after" data-icon="arrow-right" hidden>进入工作台</a></div>
        <div class="setup-actions"><button id="check-install" class="text" type="button" hidden>检查进度</button><button id="manual-upgrade" class="sec" type="button" hidden>终端升级</button></div>
        <p id="setup-resume" class="note">中断后再次执行即可继续。系统授权在本机确认；Agent 安装和登录由你选择。</p>
      </section>
      <section id="versions" class="setup" hidden>
        <div class="setup-heading"><h2 id="versions-title">本地版本</h2><button id="close-versions" class="text" type="button">关闭</button></div>
        <p class="note">自动检查运行中的任务、节点和回滚版本。删除只清理所选程序版本，任务与工作文件保留。</p>
        <div class="release-summary"><span id="versions-state" role="status"></span><button id="refresh-versions" class="text" type="button">重新检查</button></div>
        <div class="setup-actions"><button id="cleanup-versions" class="sec" type="button" hidden disabled>一键清理未使用版本</button></div>
        <p id="cleanup-state" class="note" role="status" hidden></p>
        <div id="version-confirm" class="version-confirm" hidden><span id="version-confirm-text"></span><div><button id="delete-version" class="sec" type="button">确认删除</button><button id="cancel-delete-version" class="text" type="button">取消</button></div></div>
        <div id="versions-list" class="versions-list"></div>
      </section>
      <p class="footnote">任务在所选设备执行，共享 Context 保存在 Junction。</p>
    </section>
<p id="device-manager-error" class="error" role="alert" hidden></p>`;
  document.body.append(dialog);
  const $ = id => dialog.querySelector('#' + id);
  const reference = () => getReference?.() || null;
  const installedPath = device => withContext(legacyLocalWorkspaceEnabled() ? '/local/open/' + encodeURIComponent(device) : devicePath(device, user), reference());
  const enter = url => { if (onEnter) onEnter(url); else location.assign(Theme.url(url)); };
  const openDevice = (url, id) => { if (onEnter) onEnter(url, id); else enter(url); };
  const currentUser = user, installationKey = 'switchyard-install:' + user;
  let installationId = '', lastDevices = '', refreshing = false, navigating = false;
  let retryDiscovery = false, decidingBinding = '';
  let setupDevice = null;
  let setupAutomatic=false, dispatchUncertain=false, dispatchRejected='', knownDevices=[];
  let startingInstallation = false;
  let versionsDevice = null, versionsRequest = 0, deletingVersion = false, selectedVersion = null;
  let versionItems=[], cleanupJob=null, cleanupTimer=0, cleanupSupported=false;
  try { installationId = sessionStorage.getItem(installationKey) || ''; } catch {}
  try { setupAutomatic=!!installationId && sessionStorage.getItem(installationKey+':automatic')===installationId; } catch {}
  function rememberInstallation(id,automatic) {
    installationId=id;setupAutomatic=automatic;
    try {sessionStorage.setItem(installationKey,id);if(automatic)sessionStorage.setItem(installationKey+':automatic',id);else sessionStorage.removeItem(installationKey+':automatic');}catch{}
  }
  async function api(route, body, method = 'POST') {
    let response;
    try { response = await fetch('/hub/' + route, {signal:AbortSignal.timeout(15000), ...(body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })}); }
    catch { throw new Error('网络连接失败，请检查网络后重试。'); }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '请求失败，请稍后再试。');
    return result;
  }
  function error(message = '') { $('device-manager-error').textContent = message; $('device-manager-error').hidden = !message; }
  function renderInstallation(record) {
    record={...record,automatic:setupAutomatic,dispatch_uncertain:dispatchUncertain};
    if(dispatchRejected && record.status==='pending')record={...record,status:'failed',issue:'service'};
    const view=installationView(record);
    const upgrade = !!record.target?.device_id;
    setupDevice = upgrade ? { ...knownDevices.find(d=>d.id===record.target.device_id), id:record.target.device_id, name:record.device_name || '指定设备' } : null;
    $('setup').hidden=false;
    $('setup-status').textContent=view.title;
    $('setup-status').previousElementSibling.className='dot '+view.tone;
    $('setup-detail').textContent=view.detail;
    if(dispatchRejected && record.status==='failed'){$('setup-status').textContent='升级尚未启动';$('setup-detail').textContent=dispatchRejected;}
    $('setup-progress').hidden=record.status==='pending' || record.issue.startsWith('account');
    $('setup-progress').value=view.progress;
    $('command').parentElement.hidden=setupAutomatic || !$('command').textContent;
    const conflict=record.account_conflict;
    $('setup-title').textContent=conflict?'确认设备归属':upgrade ? `更新「${setupDevice.name}」` : '连接这台电脑';
    $('setup-help').hidden=false;
    $('setup-help').textContent = setupAutomatic
      ? view.complete ? '已完成升级，并确认新版本在线。' : '自动从云端下载安装包并更新此设备。进度与需要处理的事项会显示在下方。'
      : upgrade
      ? `复制下方命令，在「${setupDevice.name}」的终端执行。此页面会持续显示进度，并在新版本上线后确认完成。`
      : '在本机终端执行一次。自动检测并安装缺失的 Node.js、Git、tmux 等工具，每一步验证通过后继续。';
    $('setup-version').hidden = !record.target;
    $('setup-version').textContent = record.target ? '本次目标版本：' + releaseLabel(record.target) : '';
    $('setup-resume').textContent = upgrade
      ? '账号、任务和工作目录保留。切换时网页会短暂重连，正在运行的 Agent 会话继续运行；新建或停止后恢复的任务使用新版本。'
      : '中断后再次执行即可继续。系统授权在本机确认；Agent 安装和登录由你选择。';
    $('setup-resume').hidden=record.issue.startsWith('account') || view.complete;
    $('keep-binding').hidden=$('switch-binding').hidden=!conflict;
    $('keep-binding').textContent=decidingBinding==='keep-account'?'正在保留…':'保留原账号';
    $('switch-binding').textContent=decidingBinding==='rebind'?'正在切换…':conflict?`切换到 ${conflict.to_username}`:'切换到当前账号';
    $('keep-binding').disabled=$('switch-binding').disabled=!!decidingBinding;
    $('retry-install').textContent=setupAutomatic?'重试一键升级':'重新生成命令';
    $('retry-install').hidden=conflict || record.issue==='account_kept' || !(view.retry || (!setupAutomatic && !$('command').textContent && !view.complete));
    $('check-install').hidden=!setupAutomatic || view.complete;
    $('manual-upgrade').hidden=!setupAutomatic || view.complete;
    $('manual-upgrade').className=['failed','paused'].includes(record.status) && ['tools','permission','unsupported'].includes(record.issue) ? 'primary' : 'sec';
    if(conflict || record.issue==='account_kept' || record.issue==='account_changed'){
      $('command').parentElement.hidden=true; $('setup-help').hidden=true;
    }
    $('setup-enter').hidden=!view.complete;
    if(view.complete){
      $('setup-enter').href=installedPath(record.device_id);
      $('setup-enter').textContent='开始工作';
      $('setup-enter').onclick = event => { event.preventDefault(); openDevice($('setup-enter').getAttribute('href'), record.device_id); };
      $('command').parentElement.hidden=true; $('setup-help').hidden=true;
    }
  }
  function openInstalledWorkspace(record, items) {
    // Only continue the installation initiated in this tab. Normal entry needs
    // an online device; the archived direct route also needs its local listener.
    if (record.target?.device_id || !dialog.open || document.hidden || !installationView(record).complete || !items.some(d => d.id === record.device_id && d.online && (!legacyLocalWorkspaceEnabled() || d.local_workspace))) return;
    installationId = '';
    try { sessionStorage.removeItem(installationKey); } catch {}
    $('setup-status').textContent = '连接成功 · 正在打开工作台';
    navigating = true;
    enter(installedPath(record.device_id));
  }
  const computer = '<span class="j-icon" data-icon="monitor" aria-hidden="true"></span>';
  async function refresh() {
    if (refreshing || navigating) return;
    refreshing=true;
    try {
    const id=installationId;
    const [{items, latest_release:latest}, installation] = await Promise.all([api('devices'),id ? api('installations/'+id) : null]);
    knownDevices=items;
    $('latest-release').textContent = latest ? '最新版本：' + releaseLabel(latest) : '正式版本暂不可用';
    if(installation && installationId===id){
      if(setupAutomatic && installation.status!=='succeeded' && items.some(d=>d.id===installation.target?.device_id && d.online && d.automatic_upgrade)){
        try {
          const state=await upgradeApi(installation.target.device_id);
          if(state.upgrade?.installation_id===id && state.upgrade.state==='failed')Object.assign(installation,{status:'failed',issue:state.upgrade.issue});
        }catch{}
      }
      if(installationId!==id)return;
      if(installation.status!=='pending'){if(dispatchUncertain)error();dispatchRejected='';dispatchUncertain=false;}
      renderInstallation(installation);
      openInstalledWorkspace(installation,items);
    }
    if (navigating) return;
    const discovery = await discoverLocalDevice(currentUser, items, { retry: retryDiscovery });
    retryDiscovery = false;
    const local = discovery.local?.device;
    onDevices?.(items, discovery);
    $('install').hidden = items.some(d => d.id === local);
    $('local-detection').hidden = !discovery.blocked;
    const busy=installation && setupAutomatic && !installationView(installation).complete && ['pending','running','waiting'].includes(installation.status) && installation.expires>Date.now() ? installation.target?.device_id : null;
    const signature = JSON.stringify([local, reference(), latest, busy, items.map(d => [d.id, d.name, !!d.online, d.release?.revision, d.release_management,d.automatic_upgrade])]);
    if (signature === lastDevices) return;
    lastDevices = signature;
    const existing = new Map([...$('devices').children].map(card => [card.dataset.deviceId, card]));
    const cards = [];
    if (!items.length) {
      const empty = document.createElement('div'); empty.className = 'empty';
      empty.innerHTML = '<strong>把你的电脑接入工作台</strong><p>安装一次本机节点，之后打开这个网页就能继续工作。</p>';
      cards.push(empty);
    }
    for (const d of items) {
      const version = releaseView(d, latest);
      const key = JSON.stringify([d.name, !!d.online, d.id === local, reference(), version, d.release_management,d.automatic_upgrade,d.id===busy]);
      const previous = existing.get(d.id);
      if (previous?.dataset.version === key) { cards.push(previous); continue; }
      const card = document.createElement('article'); card.className = 'device';
      card.dataset.deviceId = d.id; card.dataset.version = key;
      card.innerHTML = `<div class="device-title"><span class="device-icon">${computer}</span><div><div class="device-name"></div><div class="status"><span class="dot ${d.online ? 'online' : ''}"></span>${d.id === local ? '本机 · ' : ''}${d.online ? '在线' : '离线 · 等待节点连接'}</div><div class="device-version"></div></div></div><div class="device-actions"><button class="text device-update" type="button"></button><a class="enter j-icon-after ${d.online ? '' : 'offline'}" data-icon="arrow-right">开始工作</a><button class="text device-unbind">解除绑定</button></div>`;
      card.querySelector('.device-name').textContent = d.name;
      card.querySelector('.device-version').textContent = version.text;
      const update = card.querySelector('.device-update');
      update.textContent = d.id===busy?'升级中…':version.action; update.disabled = !version.available || d.id===busy;
      update.onclick = () => startInstallation(d,!!d.online && !!d.automatic_upgrade);
      if (d.release_management && d.online) {
        const manage = document.createElement('button'); manage.type='button'; manage.className='text manage-versions'; manage.textContent='本地版本';
        manage.onclick = () => {
          if(deletingVersion)return;
          versionsDevice=d; $('versions').hidden=false; $('versions-title').textContent=d.name+' · 本地版本';
          void refreshVersions().then(()=>{if(versionsDevice?.id===d.id)$('versions').querySelector('.setup-heading').scrollIntoView({block:'start',behavior:'instant'});});
        };
        card.querySelector('.device-actions').insertBefore(manage, card.querySelector('.device-unbind'));
      }
      const enter = card.querySelector('a'); enter.dataset.themeLink = '';
      if (d.online) {
        enter.href = withContext(devicePath(d.id, currentUser), reference());
        configureDeviceLink(enter, d.id, document.getElementById('cloud-device-switcher')?.dataset.deviceId || preferredDevice(items, currentUser)?.id);
        if (reference()) enter.textContent = '在此设备继续';
        enter.onclick = event => { if (enter.target === '_blank' || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); openDevice(enter.getAttribute('href'), d.id); };
      }
      else { enter.setAttribute('aria-disabled', 'true'); enter.textContent = '设备离线'; }
      card.querySelector('.device-unbind').onclick = async () => {
        if (!confirm(`解除「${d.name}」的绑定？云端将不能再控制它，本机任务仍会保留。`)) return;
        try { await api('devices/' + d.id, {}, 'DELETE'); forgetLocalDevice(currentUser, d.id); await refresh(); } catch (e) { error(e.message); }
      };
      cards.push(card);
      window.PageLoad.fade(card);
    }
    reconcileChildren($('devices'), cards);
    } finally { refreshing=false; }
  }
  async function upgradeApi(id,code) {
    const response=await fetch('/nodes/'+encodeURIComponent(id)+'/api/system/upgrade',{signal:AbortSignal.timeout(20000),
      ...(code===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})})});
    const result=await response.json();if(!response.ok){const failure=Error(result.error || '设备暂时无法启动升级，请稍后重试或选择终端升级。');failure.rejected=true;throw failure;}return result;
  }
  async function startInstallation(device = null,automatic=false) {
    if (startingInstallation) return;
    startingInstallation = true;
    error(); dispatchUncertain=false;dispatchRejected='';$('install').disabled = true;
    try {
      const { code, origin, installation_id } = await api('pairings', device ? { device_id:device.id } : {});
      rememberInstallation(installation_id,automatic);
      // Only the non-secret status ID is kept across reloads. The one-use code
      // is claimed by the installer within ten minutes, never stored in the web.
      $('command').textContent = `curl -fsS '${origin}/install.sh' | bash -s -- '${code}'`;
      $('command').parentElement.hidden = false; $('setup-help').hidden = false; $('setup').hidden = false;
      renderInstallation(await api('installations/'+installationId));
      $('setup').scrollIntoView({ block:'nearest', behavior:'instant' });
      if(automatic){
        try {
          const accepted=await upgradeApi(device.id,code);
          if(accepted.installation_id!==installationId)$('command').textContent='';
          rememberInstallation(accepted.installation_id,true);
        }catch(e){dispatchUncertain=!e.rejected;dispatchRejected=e.rejected?e.message:'';error(e.rejected?e.message:'尚未确认升级结果。正在检查进度，请勿重复提交；也可使用终端升级。');}
        await refresh();
      }
    } catch (e) { error(e.message); } finally { $('install').disabled = false; startingInstallation = false; }
  }
  $('install').onclick = () => startInstallation();
  $('retry-install').onclick = () => startInstallation(setupDevice,setupAutomatic && !!setupDevice?.online && !!setupDevice?.automatic_upgrade);
  $('check-install').onclick=async()=>{ $('check-install').disabled=true;try{await refresh();}catch(e){error(e.message);}finally{$('check-install').disabled=false;} };
  $('manual-upgrade').onclick=async()=>{
    if(startingInstallation)return;
    if(!$('command').textContent){await startInstallation(setupDevice,false);return;}
    rememberInstallation(installationId,false);dispatchUncertain=false;dispatchRejected='';error();
    try{renderInstallation(await api('installations/'+installationId));$('command').parentElement.hidden=false;$('command').scrollIntoView({block:'nearest',behavior:'instant'});}catch(e){error(e.message);}
  };
  $('check-release').onclick = async () => {
    $('check-release').disabled = true; error();
    try { await refresh(); } catch (e) { error(e.message); }
    finally { $('check-release').disabled = false; }
  };
  const bytes = value => value == null ? '大小未知' : value === 0 ? '0 B' : value >= 1024**3 ? (value / 1024**3).toFixed(1)+' GiB' : Math.max(1,Math.round(value / 1024**2))+' MiB';
  async function versionApi(device, suffix = '', method = 'GET', body) {
    let response;
    try { response = await fetch('/nodes/'+encodeURIComponent(device.id)+'/api/system/releases'+suffix,{method,signal:AbortSignal.timeout(60000),
      ...(body===undefined ? {} : {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}); }
    catch { throw Error('连接中断，暂时无法确认结果。请重新检查版本列表。'); }
    const result=await response.json();
    if(!response.ok)throw Error(result.error || '版本操作未完成，请重试。');
    return result;
  }
  function renderCleanup(job) {
    cleanupJob=job || null;
    const running=job?.status==='running';
    $('cleanup-state').hidden=!job;
    $('cleanup-state').textContent=!job ? '' : running ? `正在清理 ${job.processed}/${job.total} · 已释放 ${bytes(job.reclaimed_bytes)}`
      : `已清理 ${job.deleted} 个版本 · 释放 ${bytes(job.reclaimed_bytes)}${job.skipped.length ? ' · '+job.skipped.length+' 个已跳过：'+[...new Set(job.skipped.map(item=>item.reason))].join('；') : ''}`;
    $('cleanup-versions').disabled=running || deletingVersion || !versionItems.some(item=>item.can_delete);
    for(const row of $('versions-list').children) {
      const item=versionItems.find(item=>item.id===row.dataset.releaseId);
      row.querySelector('button').disabled=running || deletingVersion || !item?.can_delete;
    }
  }
  function pollCleanup(device,request) {
    clearTimeout(cleanupTimer);
    cleanupTimer=setTimeout(async()=>{
      if(request!==versionsRequest || versionsDevice?.id!==device.id || $('versions').hidden || !dialog.open)return;
      try {
        const result=await versionApi(device,'/cleanup');
        if(request!==versionsRequest || versionsDevice?.id!==device.id)return;
        renderCleanup(result.cleanup);
        if(result.cleanup?.status==='running')pollCleanup(device,request);
        else {
          await refreshVersions();
          if(versionsDevice?.id===device.id && cleanupJob)$('cleanup-state').scrollIntoView({block:'nearest',behavior:'instant'});
        }
      } catch(e) { if(request===versionsRequest){$('cleanup-state').hidden=false;$('cleanup-state').textContent=e.message+' 点击「重新检查」确认结果。';} }
    },1500);
  }
  async function refreshVersions() {
    if (!versionsDevice || deletingVersion) return;
    const device=versionsDevice, request=++versionsRequest;
    clearTimeout(cleanupTimer);versionItems=[];cleanupSupported=false;$('cleanup-versions').hidden=true;renderCleanup(null);
    $('versions-state').textContent='正在检查版本占用…'; $('refresh-versions').disabled=true;
    selectedVersion=null; $('version-confirm').hidden=true;
    $('versions-list').replaceChildren();
    try {
      const result=await versionApi(device);
      if(request!==versionsRequest || versionsDevice?.id!==device.id)return;
      versionItems=result.items;
      cleanupSupported=Object.hasOwn(result,'cleanup');$('cleanup-versions').hidden=!cleanupSupported;
      $('versions-state').textContent=`${result.items.length} 个版本 · ${result.items.some(item=>item.bytes==null)?'总大小待核实':bytes(result.items.reduce((sum,item)=>sum+item.bytes,0))}${result.complete?'':' · 占用待核实'}`;
      const labels={current:'当前节点',configured:'下次启动使用',rollback:'回滚保留',process:'进程使用中',task:'任务使用中',session:'会话使用中',installing:'安装进行中',preparing:'近期安装，暂时保留',unknown:'占用待核实',dependency:'被其他版本依赖'};
      const rows=result.items.map(item=>{
        const row=document.createElement('div');row.className='version-row';row.dataset.releaseId=item.id;
        const info=document.createElement('div');info.className='version-info';
        const title=document.createElement('strong');title.textContent=item.revision ? `${item.version || 'Junction'} · ${item.revision.slice(0,8)}` : '安装包 '+item.id.slice(0,8);
        const status=document.createElement('span');status.textContent=item.reasons.length ? [...new Set(item.reasons.map(reason=>labels[reason] || '状态待核实'))].join(' · ') : '未被使用，可清理';
        const detail=document.createElement('small');detail.textContent=item.tasks.length ? item.tasks.map(task=>'任务 #'+task.id+' '+task.title).join('；') : new Date(item.installed_at).toLocaleString();
        info.append(title,status,detail);
        const actions=document.createElement('div');actions.className='version-actions';
        const size=document.createElement('span');size.textContent=bytes(item.bytes);
        const remove=document.createElement('button');remove.type='button';remove.className='text';remove.textContent='删除';remove.disabled=!item.can_delete;
        remove.onclick=()=>{
          if(cleanupJob?.status==='running' || deletingVersion)return;
          selectedVersion={...item,device};$('version-confirm-text').textContent=`删除版本 ${item.id.slice(0,8)}，清理约 ${bytes(item.bytes)}？`;
          $('delete-version').textContent='确认删除';
          $('version-confirm').hidden=false;$('version-confirm').scrollIntoView({block:'nearest',behavior:'instant'});$('cancel-delete-version').focus({preventScroll:true});
        };
        actions.append(size,remove);row.append(info,actions);return row;
      });
      $('versions-list').replaceChildren(...rows);
      renderCleanup(result.cleanup);
      if(result.cleanup?.status==='running')pollCleanup(device,request);
    } catch(e) { if(request===versionsRequest)$('versions-state').textContent=e.message; }
    finally { if(request===versionsRequest)$('refresh-versions').disabled=false; }
  }
  $('cleanup-versions').onclick=()=>{
    if(!versionsDevice || !cleanupSupported || deletingVersion || cleanupJob?.status==='running')return;
    const unused=versionItems.filter(item=>item.can_delete);if(!unused.length)return;
    selectedVersion={device:versionsDevice,ids:unused.map(item=>item.id)};
    $('version-confirm-text').textContent=`清理 ${unused.length} 个未使用版本，预计释放 ${bytes(unused.reduce((sum,item)=>sum+(item.bytes || 0),0))}？将逐个复核，新出现的占用会自动跳过。`;
    $('delete-version').textContent='确认清理';$('version-confirm').hidden=false;
    $('version-confirm').scrollIntoView({block:'nearest',behavior:'instant'});$('cancel-delete-version').focus({preventScroll:true});
  };
  $('refresh-versions').onclick=()=>{void refreshVersions();};
  $('close-versions').onclick=()=>{if(deletingVersion)return;versionsRequest++;clearTimeout(cleanupTimer);versionsDevice=null;$('versions').hidden=true;};
  $('cancel-delete-version').onclick=()=>{selectedVersion=null;$('version-confirm').hidden=true;};
  $('delete-version').onclick=async()=>{
    if(!selectedVersion || deletingVersion)return;
    const selected=selectedVersion;deletingVersion=true;
    $('delete-version').disabled=$('cancel-delete-version').disabled=$('refresh-versions').disabled=$('close-versions').disabled=true;
    $('cleanup-versions').disabled=true;
    $('versions-state').textContent=selected.ids ? '正在提交清理…' : '正在重新检查并删除所选版本…';
    let failure='';
    try {
      if(selected.ids)await versionApi(selected.device,'/cleanup','POST',{ids:selected.ids});
      else await versionApi(selected.device,'/'+encodeURIComponent(selected.id),'DELETE');
    }
    catch(e){failure=e.message;}
    finally {
      deletingVersion=false;selectedVersion=null;$('version-confirm').hidden=true;
      $('delete-version').disabled=$('cancel-delete-version').disabled=$('refresh-versions').disabled=$('close-versions').disabled=false;
      await refreshVersions();
      if(failure)$('versions-state').textContent=failure;
      if(selected.ids && cleanupJob)$('cleanup-state').scrollIntoView({block:'nearest',behavior:'instant'});
    }
  };
  $('retry-local').onclick = async () => {
    retryDiscovery = true; $('retry-local').disabled = true;
    try { await refresh(); } catch (e) { error(e.message); }
    finally { $('retry-local').disabled = false; }
  };
  async function decideBinding(action) {
    if(decidingBinding || !installationId)return;
    const labels=[$('keep-binding').textContent,$('switch-binding').textContent];
    decidingBinding=action;error();
    $('keep-binding').disabled=$('switch-binding').disabled=$('install').disabled=$('close-setup').disabled=true;
    $(action==='rebind'?'switch-binding':'keep-binding').textContent=action==='rebind'?'正在切换…':'正在保留…';
    const id=installationId;
    try {await api('installations/'+id+'/'+action,{});}
    catch(e){error(e.message);}
    finally {
      decidingBinding='';$('keep-binding').textContent=labels[0];$('switch-binding').textContent=labels[1];
      $('keep-binding').disabled=$('switch-binding').disabled=$('install').disabled=$('close-setup').disabled=false;
      await refresh().catch(e=>error(e.message));
    }
  }
  $('keep-binding').onclick=()=>decideBinding('keep-account');
  $('switch-binding').onclick=()=>decideBinding('rebind');
  $('close-setup').onclick = () => { $('setup').hidden = true; installationId=''; try { sessionStorage.removeItem(installationKey); } catch {} };
  $('copy').onclick = async () => {
    try { await navigator.clipboard.writeText($('command').textContent); $('copy').textContent = '已复制'; setTimeout(() => { $('copy').textContent = '复制命令'; }, 1500); }
    catch { error('请选中命令复制到本机终端。'); }
  };

  $('manager-close').onclick = () => dialog.close();
  dialog.addEventListener('click', event => { if (event.target === dialog) {
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  }});
  dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
  dialog.addEventListener('cancel', event => { if (decidingBinding) event.preventDefault(); });
  setInterval(() => { if (dialog.open && !document.hidden) refresh().catch(e => error(e.message)); }, 5000);
  return {
    open() { if (!dialog.open) dialog.showModal(); void refresh().catch(e => error(e.message)); if(versionsDevice)void refreshVersions(); },
    close() { dialog.close(); },
  };
}
