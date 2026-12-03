// Render the real UI against synthetic data; never opens an Agent or tmux.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startVisualPreview } from '../design-preview.mjs';
import { launchBrowser } from './browser.mjs';

const preview = await startVisualPreview();
const browser = await launchBrowser().catch(async error => { await preview.close(); throw error; });
const { cdp, wait } = browser;
const output = '.local/design-preview';
fs.mkdirSync(output, { recursive: true });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const shot = async (name, full = false) => {
  await pause(250);
  const metrics = full ? await cdp.send('Page.getLayoutMetrics') : null;
  const image = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full,
    ...(metrics ? { clip: { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height, scale: 1 } } : {}) });
  fs.writeFileSync(`${output}/${name}.png`, Buffer.from(image.data, 'base64'));
};
const size = (width, height = 900) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 760 });
const go = async (route, theme) => {
  await cdp.send('Page.navigate', { url: `${preview.url}${route}#theme=${theme}` });
  await wait('document.readyState === "complete" && !!window.Theme');
};
const fits = async label => {
  const layout = await cdp.evaluate('({width:innerWidth, page:document.documentElement.scrollWidth})');
  assert.ok(layout.page <= layout.width, `${label} overflows: ${JSON.stringify(layout)}`);
};
const originalWorkspace = async () => {
  const layout = await cdp.evaluate(`(() => {
    const switcher = document.getElementById('cloud-device-switcher');
    return {
      inHeader: !!switcher?.closest('header'),
      visible: !!switcher?.getClientRects().length,
      railHidden: getComputedStyle(document.getElementById('m-rail')).display === 'none',
    };
  })()`);
  assert.deepEqual(layout, { inHeader: true, visible: true, railHidden: true }, 'device selection stays in the original header, without an extra rail');
};

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('lang','zh');localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1')" });
  for (const theme of ['light', 'dark']) {
    await size(1440, 1000);
    await go('/design/gallery.html', theme);
    await wait('document.querySelectorAll(".icon-cell").length === 36');
    const colors = await cdp.evaluate(`(() => {
      const style=getComputedStyle(document.documentElement), token=name=>style.getPropertyValue('--'+name).trim();
      return { theme:Theme.theme, chrome:document.querySelector('meta[name="theme-color"]').content, bg:token('bg'),
        missing:[...document.querySelectorAll('.j-icon')].filter(icon=>getComputedStyle(icon).maskImage==='none').length };
    })()`);
    assert.equal(colors.theme, theme); assert.equal(colors.chrome, colors.bg); assert.equal(colors.missing, 0);
    assert.equal(colors.bg, { light: '#f5f0e8', dark: '#1a1613' }[theme], 'the original warm palette is preserved');
    await fits(`gallery ${theme}`); await shot(`gallery-${theme}`, true);
    await cdp.evaluate('document.getElementById("icon-size").value=64;document.getElementById("icon-size").dispatchEvent(new Event("input"));true');
    assert.equal(await cdp.evaluate('getComputedStyle(document.querySelector(".icon-cell .j-icon")).width'), '64px');
    await cdp.evaluate('document.getElementById("gallery-theme").click();true');
    assert.notEqual(await cdp.evaluate('Theme.theme'), theme);

    await go('/', theme);
    await wait('typeof connect==="function" && document.querySelectorAll(".task").length >= 3');
    await originalWorkspace();
    await cdp.evaluate('document.querySelector("#cloud-device-switcher > summary").click();true');
    await wait('document.querySelectorAll("#cloud-device-switcher .cloud-device-option").length===3');
    await shot(`device-switcher-${theme}`);
    await cdp.evaluate('document.querySelector("#cloud-device-switcher > summary").click();true');
    await cdp.evaluate('closeOnboardingModal();connect(48);true');
    await wait('document.querySelector(".term-pane:not([style*=\'display: none\']) canvas") && !document.querySelector(".term-pane:not([style*=\'display: none\']) .term-startup")');
    await cdp.evaluate('setReadMode("read");true');
    await wait('document.querySelectorAll("#term-read .rd-role").length>=2');
    await fits(`workbench ${theme}`); await shot(`workbench-${theme}`);
    await cdp.evaluate('openTaskModal(1);true');
    await wait('document.querySelector("#t-base .cs-trigger")?.textContent.includes("main")');
    await shot(`dispatch-${theme}`);
    await cdp.evaluate('document.querySelector("#t-base .cs-trigger").click();true');
    assert.equal(await cdp.evaluate('document.querySelector("#t-base").classList.contains("open")'), true);
    await cdp.evaluate('document.querySelector("#t-base .cs-opt").click();true');
    assert.equal(await cdp.evaluate('document.querySelector("#t-base").classList.contains("open")'), false);

    await go('/contexts', theme);
    await wait('document.querySelectorAll(".jx-context-card").length===6');
    await fits(`contexts ${theme}`); await shot(`contexts-${theme}`);
    await cdp.evaluate('document.getElementById("jx-search").value="移动端";document.getElementById("jx-search").dispatchEvent(new Event("input"));true');
    await wait('document.querySelectorAll(".jx-context-card").length===1');
    await cdp.evaluate('document.querySelector(".jx-card").click();true');
    await wait('document.getElementById("jx-context-continue")');
    await shot(`context-detail-${theme}`);

    for (const width of [390, 320]) {
      await size(width, 844);
      await go('/', theme);
      await wait('typeof connect==="function" && document.querySelectorAll(".task").length>=3');
      await originalWorkspace();
      await cdp.evaluate('closeOnboardingModal();true');
      await fits(`workbench ${theme} ${width}`);
      if (width === 390) await shot(`mobile-workbench-${theme}`);
      await cdp.evaluate('openTaskModal(1);true');
      await wait('document.querySelector("#t-base .cs-trigger")?.textContent.includes("main")');
      await fits(`dispatch ${theme} ${width}`);
      if (width === 390) await shot(`mobile-dispatch-${theme}`);
      await go('/contexts', theme);
      await wait('document.querySelectorAll(".jx-context-card").length===6');
      await fits(`contexts ${theme} ${width}`);
      if (width === 390) await shot(`mobile-contexts-${theme}`);
    }
    console.log(`${theme}: original warm palette, theme sync, vector sizes, selectors, Context search, desktop and 320/390px layouts passed`);
  }
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await go('/design/gallery.html', 'light');
  await wait('document.querySelectorAll(".icon-cell").length===36');
  const motion = await cdp.evaluate('getComputedStyle(document.getElementById("sample-action")).transitionDuration');
  assert.ok(motion.split(',').every(value => parseFloat(value) === 0), 'reduced motion disables transitions');
  await fits('mobile gallery');
  assert.deepEqual(browser.errors, []);
  console.log(`Reduced motion passed. Screenshots: ${output}`);
} catch (error) { await shot('failure'); throw error; }
finally { await browser.close(); await preview.close(); }
