import { showLoading, hideLoading, toast } from './feedback.js';

let running = false;
const label = (value, decision) => typeof value === 'function' ? value(decision) : value;

// Keep confirmation, the mutation and its list refresh in one operation. The
// full-screen wait also owns duplicate clicks while a confirmation is open.
export async function runTaskAction({ confirm, message, execute, refresh, success, onError }) {
  if (running) return;
  running = true;
  let loading = false;
  try {
    const decision = confirm ? await confirm() : true;
    if (!decision || decision.confirmed === false) return;
    showLoading(label(message, decision)); loading = true;
    await execute(decision);
    showLoading(t('loading.refreshingTasks'));
    if (await refresh()) toast(label(success, decision), 'success');
    else toast(t('toast.taskRefreshFailed'), 'error', 6000);
  } catch (error) {
    onError?.(error);
    toast(String(error?.message || error), 'error', 6000);
  } finally {
    if (loading) hideLoading();
    running = false;
  }
}
