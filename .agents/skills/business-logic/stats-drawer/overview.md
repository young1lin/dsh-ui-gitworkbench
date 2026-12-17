# stats-drawer Overview

> last_verified_commit: ad6bbeb
> source_packages:
> - src/client/**（面板全部）+ src/style-store.ts + src/commit-cache.ts + src/git-log.ts + src/repo-root.ts（仓库根解析）

## Quick Index
- Core entry: `src/client/index.ts` 的 `apply(ctx)` → `ctx.slots.inject('conversation.session.header.actions', ...)`
- Core service: `GitWorkbenchPanel.tsx`（面板状态编排）+ `DiffViews.tsx` / `ChangesFileTree.tsx` / `CommitHistory.tsx` / `WorkbenchControls.tsx`（功能渲染）
- Core state: 宿主 `~/.dsh/gitworkbench-style.json`（背景/CSS）、localStorage（宽度/主题）
- Most-changed spots: `GitWorkbenchPanel.tsx`、`GitWorkbenchPanel.module.css`（16 套调色板）
- High-risk spots: 后台刷新保留树的展开和选中状态。CSS 栈序、同优先级修饰类和 diff 容量上限见下文。

## Business Overview
会话头的环境卡：分支 + ahead/behind + 增删计数（干净树也显示，仅 `stats.error` 时隐藏）。兼容宿主中打开原生右侧停靠栏，缺少侧栏生命周期能力时打开浮层。停靠栏使用按需导航，浮层保留树与差异分栏，均支持任意两分支对比。

**浮层模式的 History 页签有两种排布，由读者自选**（其余页签只有左右分）：`columns` 是提交列表与树、diff 并排的三栏；`stacked` 是列表横跨整宽在上、树+diff 在下，下半部分与 Changes 页签同构。两者各有代价，所以这是选项而非修复——三栏里抽屉总宽固定，拖分隔条只是把窘迫从一栏挪到另一栏，最先让步的正是提交标题（实测 1900px 抽屉里列表只有 ~420px，标题全带省略号）；上下分则把差异区本可以有的高度让了出去。默认 `columns`，选择存 localStorage 键 `dsh-ui-gitworkbench:history-layout`，开关是 `Branch` 那一行（`.compareBar`）右端的两个图标按钮。**不要放进提交列表标题栏**——三栏下那一栏只有约 340px，标题+funnel+搜索框已经占满，第四个控件会被挤出面板，而且读者把列表拖得越窄它消失得越早（第一版就是这么错的）。这一行横跨整个抽屉、且只在 History 出现，作用域正好，也不会被它所控制的那个面板挤掉；`branches` 为空时这一行照样渲染，只是里面没有 ref 选择器。

浮层布局的 `src/client/history-layout.ts` 是唯一真源（类型、校验器、`DEFAULT_HISTORY_LAYOUT`、`COMMIT_ROW_H`）。面板用一个 `stackedHistory` 标志同时决定三件事：`.body[data-stacked]`、列表按宽还是按高（`panes.commits` / `panes.commitsTall` 是两个字段，各存各的，来回切不丢）、分隔条 `axis` 取 x 还是 y。分隔条的钳制**不需要分情况**——`neighbourWidth` 按几何判断列表在不在树旁边，堆叠时自然算出 0。`.bodyRow` **每个页签都渲染**（未堆叠时是行套行，零代价，换来一套 JSX 而非两套）。行形状也跟着排布走：三栏是两行（hash/作者/时间一行，subject 一行，48px，因为 ~340px 的窄栏挤不下四样东西）；堆叠是单行（`hash | subject | 作者 时间`，按 `git log --oneline` 的顺序——hash 定宽才能让所有标题左对齐成一列可扫的东西，28px）。行高**只有一个家**：面板把 `COMMIT_ROW_H[layout]` 作为 `--gs-commit-row` 发出去，样式表读它，泳道图元把同一个值当 prop 收——两边对不上时泳道就接不上行与行之间的缝，静默无报错，所以 `tests/commit-row-height.test.ts` 守的是这条链路而不是某个数字

浮层 chrome 分为三行：header（**分支胶囊就是 worktree 选择器本体**、齿轮下挂设置浮层、四个图标按钮 最大化/刷新/设置/关闭）、tabs、syncBar——分支名与 ↑↓ 计数全抽屉各只出现一次（曾各两处）。

原生侧栏采用双行编辑栏：WorkbenchChrome 第一行保留来源、Radix 视图菜单、刷新和更多；仓库信息与独立分支操作位于来源面板，外观与同步位于更多。EditorToolbar 第二行合并文件选择、层级、块导航、上下文引用和编辑菜单，410px 以内换行。Changes 使用官方 CodeMirror unifiedMergeView 管理差异和折叠，CRLF 比较保留原始坐标，删除 widget 接入有界子编辑器。dock-layout 按页签保存导航，900px 以内列表与代码切换，更宽时可并排。History 由 use-history-layout 观察实际面板宽度。900px 以上左侧固定提交列表，右侧先显示当前提交的文件，选中文件后加载差异。窄栏按提交→文件→代码导航。浮层使用浏览器保存的 columns/stacked 偏好。commitLayout 同时决定行形状、COMMIT_ROW_H 和泳道高度；观察器在卸载时断开。编辑器通过 CSS 隐藏以保留缓冲和撤销。提交区默认折叠。文件与代码引用通过已注册的输入来源 codec 序列化，并由公开消息节点渲染为可回跳的工作台标签。详见 [conversation-integration.md](conversation-integration.md)。

## API Entry Points（客户端 → 宿主 RPC）
| RPC | 用途 |
|---|---|
| `gitWorkbench/stats` | 工作区状态、增删计数和分支（`git status --porcelain`、`git diff HEAD --numstat` 和未跟踪文件的行数）。单文件差异由 `fileDiff` 按需加载。 |
| `gitWorkbench/followChanges` | 工作树、Git 元数据和绑定文件的合并事件流，重连时重新读取当前状态。 |
| `gitWorkbench/fileDiff` | 单文件按需 diff（tracked: `git diff HEAD --`；untracked: 宿主 readFile 合成） |
| `gitWorkbench/fileSides` | 每层读取单条字面路径。模式 160000 的子模块返回只读提交号及 `submodule: true`，内部文件的补丁不送入单文件编辑器。 |
| `gitWorkbench/submoduleChanges` | `SubmoduleChanges.tsx` 为历史和对比读取文件列表，再按需读取所选文件。提交间对比使用固定提交，工作区对比使用空目标。嵌套路径相对于顶层仓库。 |
| 子模块文件树 | `SubmoduleTree.tsx` 复用 `ChangesFileTree.tsx` 的目录、筛选和折叠规则，按可见行绘制只读预览。 |
| 子仓库导航 | 在 Changes 树点击子模块名称会进入子仓库的 Changes 树。勾选仍操作当前仓库，自动选中首行和返回上级不会触发进入。`SubmoduleNavigation.tsx` 从 `.gitmodules` 发现候选路径，清单未命中时由本次点击的 `fileSides` 结果识别 gitlink。`moduleEntry` 核对索引和子仓库根目录，旧版宿主通过 `fileSides` 和 `worktreeStatus` 核对。 |
| 子仓库切换 | 同级切换替换导航栈顶。空闲时仅准备一个候选，优先选择父仓库前 32 个改动中的子模块，进入后只准备唯一同级模块。验证父级 gitlink 和子仓库根目录后，Files 可预读文件树，Changes 可预读状态及首个文件，Compare 可并行预读分支和文件列表。点击可复用两秒内完成的预检，同一目标仍在执行的列表查询可由新视图接管一次。 |
| 子仓库预览 | `use-module-trail.ts` 管理跨视图的验证和只读状态。`ModuleVisits` 按父仓库和子仓库保留最多四份状态、历史首页和对比结果，分支或提交变更后清空旧结果。Changes 和 Compare 的明细缓存各限制为 8 MiB，预览有效期 45 秒。确认前不读取新文件，验证失败时隐藏预览。写操作重新核对工作树。 |
| 查找快捷键 | `find-shortcuts.ts` 供 CodeMirror 和 `DiffFindBar` 共用。查找框打开时 Alt+C 切换区分大小写，Alt+V 切换全词匹配。编辑器自身的层叠上下文隔离查找栏，工具栏的弹出菜单显示在查找栏上方。 |
| 子仓库对比 | `compare-selection.ts` 为只有当前分支的子仓库默认选中工作区。`SubmoduleComparison.tsx` 使用工作树提供的完整提交号，其他分支通过同一引用的 `compareRefs` 获取固定提交号。工作区比较使用 `submoduleChanges` 的空目标，按需读取补丁。 |
| `gitWorkbench/commits` / `commitStats` / `compareRefs` | 历史翻页（--topo-order，LOG_FORMAT 带 `%an`/`%cn`/`%cI`：行内作者、悬浮卡精确日期（浏览器本地时区））；IDEA 式过滤**下推 git log**（`src/log-filter.ts` 编译 `--author/-i/-E/--grep/--since/--until/pathspec`；**裸 yyyy-mm-dd 展开成 T00:00:00/T23:59:59**——git 对裸日期的时区解析在 Windows 会掉当天提交；语法解析在 `src/client/log-filter-query.ts`，漏斗弹层=**分区页签**（用户 N/日期/路径 N，恒定高度）：作者多选（`authors` RPC，shortlog **跟当前 ref**）+日期预设+**自绘日历**（`calendar.ts` 纯函数网格）+路径目录树**含文件叶子**与扁平搜索（`repoTree` RPC、`searchPaths` 纯函数））——过滤后的页仍是单次连续游走，车道图常驻；ref 选择器支持 `--all` 全部分支（哨兵，宿主/客户端各一份字面量）；git 失败透 `error` 字段（§6.13）；单提交视图 / 两分支对比 |
| `gitWorkbench/fileImage` | 文件页里的图片预览：stat 卡 4MB（`IMAGE_BYTE_CAP`）→ readFile → `sniffImage` 按**格式规范的魔数**判定 → base64。扩展名从不做判据，只做"值不值得问一次"的提示（`shouldAskForImage`：binary 无条件问；tooLarge 才看名字，因为文本护栏 2MB 比图片上限小）。表里只收**浏览器能在 `<img>` 里画出来的** 8 种（PNG/JPEG/GIF/WebP/BMP/ICO/AVIF/SVG）——TIFF、HEIC 故意不收：认出来也只会承诺一张画不出的图 |
| `gitWorkbench/revImage` | diff 窗格里的图片（变更 / 历史 / 对比）：`<rev>:<path>` 走 `git cat-file -s` 卡 4MB → `git cat-file blob` 取**字节**（`gitBytes()`，`git()` 的 UTF-8 解码会把 PNG 解坏）→ 同一个 `sniffImage`。`rev` 为空表示索引；不经文件系统，所以不过路径锁，git 自己就是边界。读哪个 rev 由客户端 `image-source.ts` 按页签与状态决定：变更页读工作区（`fileImage`）、删除的读 HEAD；历史页读该提交、删除的读**第一父提交**（`<hash>^` 不在 `isRefName` 的字母表里，父 hash 由抽屉手上的 commit 提供）；对比页读 head、删除的读 base。SVG 是文本、`binary` 为假，仍走文本 diff |
| `gitWorkbench/styleGet` / `styleSet` | 背景/CSS 两作用域读写 |

## 子模块导航和大列表

- `moduleEntry` 先确认父仓库索引中的 gitlink，再从子仓库一次读取根目录、HEAD 和当前分支。Compare 可提前加载工作区文件列表，等分支信息确定后才显示。相同父仓库、子仓库、分支和提交可使用 45 秒内的分支信息预览，快速检查不延长分支信息有效期。Changes 预览的文件在校验通过前只读。
- 切回已访问的模块时，`SidePreviewCache` 只保存成功读取的文件快照。仓库核对通过后，`moduleFileMatches` 比较磁盘原始字节与快照的版本。匹配时可以先编辑，代码块操作仍需等待最新补丁。保存有独立的版本校验。
- Files 的目录与搜索共用 `useRowWindow`。大列表搜索分批执行，换查询会取消旧任务。History 换仓库、分支或筛选条件时取消旧分页请求，迟到的结果不能解除新请求的加载状态。
- 行内差异的左右行号分别来自原文和工作区。`inline-gutter.ts` 按可见行查询 CodeMirror 的变更块，删除内容在只读子编辑器中渲染，行号按它的换行高度和滚动位置绘制。Git 补丁按整行对齐，只有编辑时的字符差异使用深色词级底纹。
- `ChunkedTokens` 用不可变行数组的身份识别文档版本。换版本后只有首块逐行相同才复用它的着色和语法状态。只比块首和块尾会让文件中间新编辑的字符串沿用旧颜色，例如 Swagger 注解的参数从常量改成带引号的文本。

## Core Flow
```mermaid
flowchart LR
  A[文件写入、Git 元数据或绑定变更] --> B[宿主共享监听合并通知]
  B --> C[按工作树共享 Git 查询]
  C --> D[状态卡、工作台和浏览器标签页更新]
  B --> E[当前文件命中通知时重新读取差异]
```

## Business Rules
- **git 一律跑在仓库根，不是会话打开的目录**：抽屉里的 path 全是仓库根相对（porcelain status / `--numstat` 无论在哪运行都这么输出），而 pathspec、`:path`、`hash-object` 参数、`ls-tree` 清单、`join(dir, path)` 全相对运行目录解析——两者只在根相等。带路径的 RPC 先 `rootedDirOf`（`src/repo-root.ts` 的 `rootedDir`，`rev-parse --show-toplevel`，非仓库回落原目录）再跑 git；`stats` 把解析并进并行批次并作为 `repoRoot` 返回（分支切换器的门拿它与 `mainWorktreePath` 比）；`commitStats` 与 `compareRefs` 的成功结果也返回 `repoRoot`，错误形状省略该键。`commitStats` 在缓存探测之后解析根。不缓存解析：子目录里中途 `git init`，下次轮询认新根。守卫：`tests/repo-root.git.test.ts`（git 侧契约）+ `tests/host-rooted-paths.test.ts`（源码扫描布线，已变异测试）（README §6.22）
- 读取状态会返回新的文件数组。树展开状态保存在会话级组件，后台刷新沿用当前 gen（README §6.0c）。
- 历史和对比的 `commitStats`、`compareRefs` 返回文件清单、计数和版本身份。选择文件后，`fileDiff` 按路径读取提交或冻结的对比范围。未跟踪文件的合成段总量上限仍为 `UNTRACKED_TOTAL_CHAR_CAP` 160KB，单文件 >1MB 先只计数。
- 分支菜单按最近提交加载候选。候选截断时，`searchBranches` 先在完整引用列表匹配，再限制返回条数。分支占用取搜索时的工作树列表，查看对应工作树只切换显示来源。
- 词级高亮 = 相邻 −/+ 行 token LCS（`attachWordRanges`，>200k 单元格退化整行）；语法色 = Shiki 本地包（`highlight.ts`，语法按需分包）
- **side-by-side 两列用整文件 pass，不用逐行 re-lex**：每列即整文件（`-U1000000` 单 hunk），`highlightWindow` 的 re-lex 是 unified diff 的重建规则，误用会把块注释无星号续行的散文涂成关键字；两列与编辑器统一 `highlightRange`（左右列缓存键分开）。Shiki 按 `\r?\n` 切分，CRLF 的 CR 不进 token，`runsOf` 把丢掉的尾部补回最后一个 run（一行的 runs 必须拼回该行）。守卫用 AST 提取调用名（`tests/side-pane-syntax.test.ts`，README §6.24）
- **行尾样式**：常规 CRLF 的回车不占代码行，行尾类型或转换显示在顶部。差异模型保留原始字节，块暂存与撤回依旧使用 Git patch。编辑缓冲使用 LF，保存时恢复原文件的 LF 或 CRLF。混合行尾、旧式 CR 和有损编码以只读方式呈现。
- 主题 8 族 × 亮暗（`themes.ts` 的 `THEME_FAMILIES` 与 CSS `[data-gs-theme]` 选择器由 `tests/theme-palettes.test.ts` 互相核对）。明暗根据 DSH 宿主的 `body[data-ds-dark-theme]` 解析。DeepSeek Harness 在双方明暗一致时读取实时宿主界面、文件差异和 Shiki token，固定为相反明暗时使用该模式的 DSH 内置色值。
- **每套调色板必须定义完整核心 token 集**：漏一个不报错——它会继承上一主题留在 `.overlay` 上的值，渲染成两主题混色（`theme-palettes.test.ts` 守完整性）。GitHub 两套逐值对住 Primer `diffBlob`（暗色 alpha 已在 `#0d1117` 上拍平，见 `drawer-chrome.test.ts` 的 `GITHUB_DIFF`）；IDEA 套读自 New UI 界面而非公开 token 文件，精度不同（源码注释写明）
- **同步条把状态穿在按钮上**：`behind>0` → Pull 染 `--gs-warn` 且计数进按钮；`ahead>0` → Push 染 `--gs-add`；无 upstream → 首推变实心 Publish（accent）；Fetch **永远中性**（只读无新闻可报，`.btnFetch` 变体被测试禁止存在——留一个安静，另两个才读得出是信号）。pull 策略选择器焊在 Pull 上（segmented）：它是 Pull 的参数，不是第三个动作。变体类 `btnAhead/btnBehind/btnPrimary/headerPicker` 只染色绝不声明几何（height/padding/font-size/border-radius/line-height）
- **快速操作不眨眼**：勾选即 git 调用，`running` 立即置禁用是对的（防第二次调用），但 ~150ms 的 `opacity:.45` 是眨眼不是反馈——凡被 `running` 新禁用的控件必须带 `data-quiet`，由样式表 `[data-quiet]:disabled { opacity: 1 }` 压掉变暗；因自身原因不可用的（如无 upstream 的 Pull）**不** quiet（`quietlyDisabled(running, sustained, noUpstream)`），否则不可用看起来可用、随操作变老再暗又是新闪烁
- **刷新不得清空它即将替换的数字**：`showsPending(loading, fileCount)`（worktree-view.ts）——loading 且文件数为 0 才显示占位；每个 tick 的普通刷新跑在屏上仍正确的数据上，按原始 loading 标志画占位会把 header 数字换成 `—` 再换回（实测 400ms，恰好读作闪烁）。该规则全文件只住 worktree-view 一处（TSX 里禁止再写 `loading && files.length === 0`）
- 会话头与原生侧栏通过 `useSyncExternalStore` 读取 `WorkbenchQuery` 中的快照。文件统计按规范化后的工作树路径共享，会话绑定和工作树列表按会话与 cwd 共享。并发读取合并，Git 操作结束即发起新一轮读取并取消过期请求。最后一个订阅释放时销毁对应结果与请求。侧栏固定在其他工作树时，状态卡仍随会话绑定。
- 会话头与可见侧栏通过 `WorkbenchEvents` 共用工作树的 dsh 流。宿主按实际路径复用原生文件监听，监听工作树、Git 索引和引用、工作树登记及绑定文件。断线重连或监听恢复触发整树核对。显式刷新和 Git 写操作回包可以直接读取。
- `WorkbenchReads` 在宿主跨标签页合并查询，限制并行 Git 读取。单工作树自动统计至少相隔 1 秒，每次完成后还留出上次读的耗时，期间保留一次补查。明确命中已知文件的通知可以按路径核对，路径不明、重命名或索引变更时核对整树。当前 diff 可独立刷新，同样的增删行数也会重读文件。
- 点击会话头入口、展开仓库菜单、重新显示保留的侧栏标签或回到浏览器窗口时补读状态。同步菜单的 ahead 和 behind 来自同一个工作树统计快照。
- 停靠栏的 `.dockSource` 先给视图、刷新和更多按钮预留位置，分支按钮的上限同时受选择器宽度和 420px 限制。悬停分支按钮可查看完整分支名和工作树路径。
- 右键会话头、来源按钮或列表中的分支名，打开复制菜单。工作树路径可右键复制目录名或根路径。`BranchSwitcher` 在主工作树提供 Git 分支切换，被其他工作树占用的行可复制名称。`Elided` 在面板内按可用宽度排版。
- 会话头部的 `EnvCard` 通过 `sessionNameCounts` 和 `formatSessionName` 省略长分支名和工作树名。默认表达式 `^(.{12}).{2,}(.{11})$` 保留开头 12 个和结尾 11 个字符，悬停可查看全名。`SessionNameSettings` 预览所选预设或自定义表达式，点击「应用规则」后将规则保存到浏览器的 `dsh-ui-gitworkbench:session-name-pattern`。
- 用户 CSS 抓手是 `data-gs-part` 稳定属性（CSS Modules 哈希类名外部选不中）
- **统一 diff（历史 / 对比）自带查找**（`diff-find.ts` 纯规则 + `use-diff-find.ts` 布线 + `DiffFindBar.tsx`）：Files 与**武装后**的 Changes 查找面板来自 CodeMirror——并排的那块经 `panels({ topContainer })` 挂进 `SideFindSeat`（`DiffFindBar.tsx`，`.sideScroll` 上方、只压工作树列，右侧让出滚动条槽），只搜缓冲区；**未武装**的并排与 unified pane 共用同一条 `DiffFindBar`，`findInSides` 两列先左后右，浏览器自带 Ctrl+F 搜不到未渲染的行。规则与 `search-count.ts` 同源——字面量、不分大小写、`MATCH_CAP` 5000 封顶且 `capped` 只在真有更多时为真；扫描**不在按键路径**（停顿 180ms 后走一遍），命中偏移保留（Enter / Shift+Enter 是索引步进、绕回），新查询落点是视口首行之后的第一个命中（`nearestHit`）；命中着色按**可视行**算（`rowHitRanges`，代价是视口的），`overlayHits` 在 `overlayRanges` 之上再切一层、保留颜色与词级标记。Ctrl/Cmd+F 挂在 `.diffWrap` 的 React `onKeyDown`（焦点在窗格内时生效），Esc 关闭并把焦点还给滚动容器（F7 仍可用）；`renderUnifiedCode`/`unifiedRowClass` 与 hit 类名住 `diff-cells.tsx`（`panel-modules.test.ts` 的 1100 行上限）
- **历史过滤框每个按键的代价与已加载行数无关**：`CommitRow` 是 `memo`，`onSelectCommit` 直接传 `setCommitHash`（setter 身份稳定，包一层函数就白 memo 了），悬浮卡的精确时间只在卡**打开**时格式化，`formatCommitDate` 的 `Intl.DateTimeFormat` 按 locale+timeZone 缓存（构造一次 ~1.5ms，曾经每行每渲染一次：116 行 12 个按键脚本 449ms，其中 190ms 在构造器、120ms 在回收它们；改后 150ms）。探针 `scripts/verify_history_filter_perf.py`

## Code Location
`GitWorkbenchPanel`（面板状态编排）、`DiffViews`（diff / CodeMirror / 区块操作）、`BinaryFilePane` + `image-source`（diff 窗格里的图片，按页签/状态选 rev）、`DiffFindBar` + `use-diff-find` + `diff-find`（统一 diff 查找）、`ChangesFileTree`（变更树）、`CommitHistory`（历史与过滤）、`WorkbenchControls`（面板控制）、`parseRows/gutterSides`（diff-model）、`samePath/viewedPath/sessionTree/showsPending/badgeRepeatsBranch/splitPath/branchOfWorktree/rootOfWorktree`（worktree-view，纯函数、不 import React/CSS 才可测）、`resolveTheme/effectiveBackground/effectiveCss`（themes）、`sanitizeEntry/IMAGE_PATTERN`（style-store，image 只收 base64 data: URL）、`CommitPayloadCache`（commit-hash 内容寻址 LRU）、`parseLog`（git-log，`--pretty=format:` 解析）
逐处变更：`client/diff-nav.ts` 管两套几何。History/Compare 的 unified diff 用 `stepToBlock` + `anchorFor`/`anchorFrom`/`scrollTopFor` 按视口环形前后跳；working-tree side pane 用 `stepBlockIndex` 按显式 current block 前后跳，阅读模式从固定行高的 aligned rows 推导块顶，编辑模式从 working-tree 真实行号推导 CodeMirror dense 行的块顶。点击差异块会选中它，当前块画完整外框；选择以 diff identity 为键，刷新后不复用旧块号。pane 头部常驻 F7 / Shift+F7 与 `current / total`：Unstaged 提供 Stage/Revert hunk，Staged 提供 Unstage hunk，多块文件另有 Unstage file（同一 stale-sha patch 路径一次选齐所有块）；buffer dirty 时区块按钮保持可见但禁用，Save/Discard edits 仍可用
结构不变量守卫：`tests/drawer-chrome.test.ts`（按钮词汇表/修饰类序/省略规则/quiet 标记/showsPending 单点）、`tests/diff-regression.test.ts`（栈序/设置浮层/图标按钮/diff 行高）、`tests/edit-hunk-actions.test.ts`（两层 current block、固定 Stage/Revert/Unstage 出口与 dirty 禁用分层）

## Database（状态文件）
`~/.dsh/gitworkbench-style.json`：`{v:1, global, projects{repoRoot}}`，项目优先；背景图整条取项目、CSS 两作用域叠加（global 前 project 后）

## Potential Pitfalls
- **抽屉整层必须 portal 到 `document.body`**：Harness 会话标题区的 `.titleCluster` 同时使用 `overflow: clip` 与 `mask-image`；挂在 `conversation.session.header.actions` 的 fixed 后代也会被遮罩裁成标题条。`Drawer` 用 `createPortal` 返回整个 `data-gs-part="overlay"`，入口卡片保留在会话头；调色板和历史菜单的 portal 容器都在 overlay 上。`tests/panel-modules.test.ts` 通过 AST 守卫返回值、body 目标和 react-dom 值导入（README §6.29）。
- **提交行高是一个事实两个家**：`GRAPH_ROW_H`（TSX，车道 SVG 的高度）与 `.commitLine{height}`（CSS，行的高度）必须相等——不等不会报错，只是每条车道线在行与行的接缝处差一截，读者跟着的那股辫子就散了。`tests/commit-row-height.test.ts` 扣住（扫源码前先剥注释：本仓库已两次被注释里的散文骗过），并做过变异测试
- **CSS 栈序是序关系不是数字表**：`.drawer > .header > .tabs > .compareBar > .syncBar` 的 z-index 必须沿 DOM 序**严格递减**，最低一条 bar 仍 > `.body`（z-index 1）。popover 只向下弹，上方 bar 的菜单必须压过下方一切 bar。曾三次踩坑：bar 与 `.body` 同层菜单被吃；全部 bar 同为 20 时上层菜单被下层吸掉；header 与 tabs 打平 23 时后者（源码序靠后的兄弟）吞掉 worktree 菜单——**同值即输**，测试因此断言严格递减而非硬编码数字
- **逐处变更导航的两条不变式**（`client/diff-nav.ts`）：①**留出的上文必须加回去**——落点停在变更上方 3 行（`NAV_PEEK_PX=60`）好让上一行可见，但下一次算「下一处」时若不把这 60px 加回锚点，刚落到的那块仍然算「在视口顶之下」,每次按都停在同一块（`anchorFor`/`scrollTopFor` 成对存在就是为这个；变异测试会得到 `[0,0,0]`）。②**文件末尾的块滚不到 peek 线**——滚动条先到底，`scrollTop` 不再变化，视口就无法表达「我在哪」,于是永远绕不回第一块。解法是 `anchorFrom`:视口没动过就改用「上次落到的块」当锚点，手滚一下立即交还给视口。**这条纯测试预测不到**（纯模型没有地板），是 live 探针 `verify_diff_nav.py` 抓出来的
- **`.sidePane` 必须 `tabIndex={-1}`**,否则 F7 收不到：处理器挂在 pane 上，而 diff 文本不可聚焦，点它焦点留在 body,React 的 onKeyDown 路径里根本没有 pane
- **可编辑必须自己说出来**：Files 页签的编辑器是**打开即可写**（没有 arm 按钮），而等宽文本本身长得不像输入框——读者只能靠「敲一下试试」来判断，而只读文件（混合行尾 / CR / 非 UTF-8，`armRefusal`）会把这一敲**默默吃掉**。所以 `.cmHost[data-editable]::before` 在编辑器最左侧画一条 2px 竖线：静息 0.32、`:focus-within` 满亮（顺带说明「键盘焦点在这个面板」）。关键是这条线的开关与 `EditorState.readOnly` **同源于一个布尔**(`CodeEditor` 里的 `editable`)——一个亮着却拒收按键的面板比没有提示更糟；`tests/editable-cue.test.ts` 守的就是这个同源关系（已做变异测试），live 探针 `verify_editable_cue.py` 量的是 `::before` 真的被画出来
- **图片渲染必须走 `<img src="blob:">`，绝不内联 SVG**：HTML 规范定义 `<img>` 内的文档是 *non-scripted context*——`<script>` 不执行、事件属性不触发、外部引用不加载。这条规范保证（而非某个消毒库）才是 SVG 能安全显示的原因；内联同一段 markup 会把三条保证全部交出去。blob 而非 `data:` URI：DOM 里只留一个短串，且**可以 revoke**——不 revoke 的 blob URL 会把字节钉死到文档生命周期，翻五十张截图就留五十份
- **魔数只是第一道闸，浏览器解码器才是终审**：宿主说"这些字节自称是 PNG"，只有解码器能说"它真的是"。所以 `onError` 必须有话说（`imageBroken`），空框比错话更像 bug
- **SVG 判定必须结构化跳过 prologue，不能 `indexOf('<svg')`**：扫 12.5 万个真实文件发现两类反例——(1) DOCTYPE 带**内部子集** `[ <!ATTLIST …> ]`，子集里的声明自带 `>`，扫到第一个 `>` 会停在子集中间（matplotlib `hand.svg` 就是，曾是唯一漏网）；(2) **148 个 `.svelte`** 文件正文第一个元素就是 `<svg>`——它们是"关于图标的代码"，作者打开是要读代码的。签名分不出这两者，**文件名可以**，所以 SVG 预览同时要求名字是 `.svg`
- **同优先级修饰类必须压过基类**：`` `${css.base} ${css.mod}` `` 与基类同 specificity，谁赢由样式表源码序决定——修饰类写在共享词汇表（文件后部）之前就静默失效（规则在、值对、渲染像没写）。修法：限定成 `.refButton.headerPicker` / `.refPop.settingsPop`（更高优先级、位置无关）。`drawer-chrome.test.ts` 从 TSX 读出全部类组合自动覆盖后来者；注意只比"裸选择器"规则（`.btn:disabled`、`.pullGroup > .btn` 本就更高优先级、合法地赢）
- **对源码文本做断言的三条纪律**（本仓库已两次被注释骗过）：先剥注释（CSS/TSX 注释会被吞进"选择器"或被数成出现次数）；miss 读作 pass，必须 `rules.length > 0` 兜底（曾因正则限定后循环跑零次而"全绿"）；新断言做变异验证（改掉被守代码确认变红）
- Playwright 对此 UI：禁 `networkidle`（长连 WebSocket）；哈希类名用 `[class*=local]`；无头默认英文词典（zh/en 双匹配）
- 客户端 `@deepseek-ai/*` 必须 `import type`（bundle 纯度门）
- **行尾转换**：CHANGES 树来自 Git 状态，显示层归并普通行尾标记。保存的版本使用 Git 差异给合并视图定位，避免大文件里近似字符对齐误标未改代码。Git 配置的 clean 过滤可能把不同磁盘字节视为相同，编辑保存用未经过滤的 blob 哈希识别变化。
- `commitStats` 可按不可变 hash 缓存。工作区 `stats` 只持有订阅期间最新的显示结果，每次刷新都向宿主重新读取。

## Related Docs
[文件路径与会话输入接口](conversation-integration.md)（Session 输入动作、结构化引用、worktree 路径与菜单版本差异）

[write-ops](../write-ops/overview.md)（树上的勾选与提交框）、[plugin-loading](../plugin-loading/overview.md)（插槽注册与 RPC 通道）、[worktree-emulation](../worktree-emulation/overview.md)（header 选择器的显示推导与 pin 规则）

工作台接入原生停靠栏及选区 / 差异块快照的生命周期与输入事务，见 [conversation-integration.md](conversation-integration.md)。
