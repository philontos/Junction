export const releaseLabel = release => release ? `${release.version} · ${release.revision.slice(0, 8)}` : '版本未上报';

export function releaseView(device, latest) {
  const current = device.release;
  if (!latest) return { text: '正式版本暂不可用', action: '检查更新', available: false };
  if (!current) return { text: '旧节点 · 升级后可查看版本', action: '升级指引', available: true };
  // Repacking the same commit can change the tar hash without changing software.
  if (current.revision === latest.revision) return { text: `${releaseLabel(current)} · ${device.online ? '已是最新' : '上次版本'}`, action: '已是最新', available: false };
  return { text: `${releaseLabel(current)} · 可更新`, action: device.online && device.automatic_upgrade ? '一键升级' : '升级引导', available: true };
}
