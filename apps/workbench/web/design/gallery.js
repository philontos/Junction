import { icons } from './icons.mjs';

const $ = id => document.getElementById(id);
for (const name of Object.keys(icons)) {
  const cell = document.createElement('div'); cell.className = 'icon-cell';
  const icon = document.createElement('span'); icon.className = 'j-icon'; icon.dataset.icon = name; icon.setAttribute('aria-hidden', 'true');
  const label = document.createElement('small'); label.textContent = name;
  cell.append(icon, label); $('icons').append(cell);
}
function paint() {
  $('gallery-theme').innerHTML = `<span class="j-icon" data-icon="${Theme.theme === 'dark' ? 'sun' : 'moon'}" aria-hidden="true"></span>`;
  $('gallery-theme').setAttribute('aria-label', Theme.theme === 'dark' ? '切换浅色主题' : '切换深色主题');
  $('palette').replaceChildren();
  const tokens = getComputedStyle(document.documentElement);
  for (const [name, label] of [['bg', '底色'], ['surface', '表面'], ['text', '墨色'], ['accent', '陶土'], ['green', '鼠尾草'], ['amber', '麦色']]) {
    const swatch = document.createElement('div'); swatch.className = 'swatch';
    const color = document.createElement('div'); color.className = 'swatch-color'; color.style.background = `var(--${name})`;
    const title = document.createElement('span'); title.className = 'swatch-label'; title.textContent = label;
    const code = document.createElement('code'); code.textContent = tokens.getPropertyValue(`--${name}`).trim();
    swatch.append(color, title, code); $('palette').append(swatch);
  }
}
$('gallery-theme').onclick = () => Theme.toggle(); Theme.onChange = paint; paint();
$('icon-size').oninput = event => { $('icons').style.setProperty('--icon-size', `${event.target.value}px`); $('size-value').value = `${event.target.value} px`; };
$('sample-action').onclick = () => { $('sample-feedback').textContent = '已选择 · 这是交互样本'; };
$('sample-reset').onclick = () => { $('sample-feedback').textContent = '试试点击、悬停，或用 Tab 移动焦点。'; };
