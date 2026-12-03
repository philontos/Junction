# Junction 视觉语言

延续 Junction 原有的深褐、暖纸与陶土色。产品界面使用系统字体、轻线条、安静的状态色；保留现有 Junction 矢量词标。深浅主题共享同一套语义，默认主题与用户偏好保持兼容。

## 文件与边界

| 文件 | 用途 |
| --- | --- |
| `tokens.css` | 色彩、字体、间距、圆角、阴影与动效参数的公共入口 |
| `brand.mjs` | 词标和浏览器图标的共用几何母版，生成兼容的 `/assets/junction-*.svg` |
| `icons.mjs` | 36 个原创图标的几何母版 |
| `icons.css`、`icons.svg` | 自动生成的 CSS mask 与 SVG symbol 文件 |
| `foundation.css` | 原有按钮尺寸与状态，以及减少动态效果 |
| `index.css` | 完整视觉模块入口 |
| `gallery.html` | 明暗主题、14–64px 图标与交互样本 |

业务 CSS 保留原有布局、尺寸、间距和响应式行为，只替换图标绘制。机器切换继续使用顶部设备下拉；图标模块不增加导航栏或移动任何入口。此模块没有任务、账号、数据库或网络请求。终端原始输出、用户文本和键盘按键标签不作为产品图标替换。

`css/app.css` 引入完整入口。HTML 在 `theme.js` 前单独加载 `tokens.css`，使首次绘制与浏览器地址栏读取同一套背景色；`theme.js` 继续负责原来的偏好保存、跨页面传递和终端主题通知。

## 使用

```html
<button type="button" class="sec" aria-label="添加任务">
  <span class="j-icon" data-icon="plus" aria-hidden="true"></span>
</button>
```

图标默认 16px，通过 `--icon-size` 改为 14、20、24 或其他尺寸。图标继承文字颜色，不携带操作语义；按钮应有可见文字、`aria-label` 或可访问的本地化标题。不要在图标中放用户输入。

`j-icon-before` / `j-icon-after` 配合 `data-icon` 可在文字按钮前后加图标，语言切换更新文字时不会覆盖图标。

已有 CSS 图标可直接引用 `mask: var(--icon-search) center / contain no-repeat`，同时保留 `-webkit-mask`。使用 CSS mask 不需要 JavaScript 或图标字体。

颜色按用途选择：正文 `--text`，辅助信息 `--muted`，弱信息 `--faint`，主要操作 `--accent-strong` 与 `--on-accent`，状态 `--green` / `--amber` / `--red-text`。状态还应提供文字，不能只靠色彩区分。背景、表面层次、正文、强调与状态色均沿用原有配色。本次重点是图标和控件的统一，不重新制定色板。

图标统一 24 × 24 网格、1.6 单位描边、圆端点与圆连接。修改 `icons.mjs` 后运行：

```sh
npm run design:build
```

提交母版及生成文件。Logo、favicon 与 UI 图标通过同一条构建命令生成；保留现有的 J 轮廓和品牌颜色。图标与颜色由浏览器原生 SVG/CSS 渲染，不需要运行时依赖。旧 PNG 文件保留给旧页面与浏览器回退使用，当前界面采用 SVG。

按钮沿用现有圆角、内边距和悬停样式，不增加全局点击缩放。图标切换可使用共享的短过渡参数；`prefers-reduced-motion: reduce` 下取消按钮过渡。

## 查看与验证

```sh
npm run design:preview
# http://127.0.0.1:14614/design/gallery.html
# / 为工作台，/contexts 为 Context 页面

npm run test:design
npm run test:agent-presentation
npm run typecheck
```

预览复用正式工作台的 `workspaceHtml` 与顶部设备切换入口，使用内存示例数据，不连接数据库或启动 Agent；写操作返回预览提示。需要指定内网接口时设置 `PREVIEW_HOST` 和 `PORT`。截图写入 Git 忽略的 `.local/design-preview/`。

设计检查覆盖顶部设备切换与隐藏的旧机器栏、明暗主题的原有配色与浏览器地址栏同步、图标缩放、选择器、Context 搜索、320/390px 手机布局和减少动态效果；Agent 展示检查继续验证阅读与输入的既有行为。
