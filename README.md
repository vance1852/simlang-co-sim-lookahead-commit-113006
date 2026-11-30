# 协同仿真语言的前瞻编译与迟到事件提交

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

horizon 是发送方保证不会再有严格早于它的消息。checkpoint 可回退合成模型。preview 未公开，published 为已见。规程不要求提前显示任何无法承诺的结果。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 联调规程语言

`src/program.mjs`。语句以分号或换行分隔，行号出现在报错里。

```
model lift sends reached to load delay >= 2;
model load sends settled to lift delay >= 1;
publish after settled rollback 1 buffer 2;
irreversible publish;
model note independent;
```

- `model … sends … to … delay >= n`：端间依赖与最早可发事件间隔。
- `model … independent`：无端间依赖的端。
- `publish after a [and b] [rollback n] [buffer n]`：不可回退的发布动作与
  需要保存的状态边界。`irreversible publish` 修饰最近一条发布，或作为
  默认值作用于全部发布。`irreversible` 只是声明，运行时不因此改变提交规则。
- 同一端不能既发送又独立；重复的发布信号、向规程中不存在的端发送都会在
  编译期报告。

## 跨端编译

`src/compile.mjs` 把规程 + 端约定编译为每端可独立推进的计划：

- `freeRun`：没有端间依赖、可先跑的端。
- `gated`：必须等到足够前瞻保证的端。
- `blocked`：受限端的**具体限制**（`cannot_advance`、`no_proof_path`、
  `readonly_endpoint`、`dependency_blocked`……），并列在
  `blockedSummary` 与 `blockedPublications` 里。
- 某端被限制时只拦截依赖它的发布；无依赖路径继续编译。

### 端约定与目标约束

`records.targets` 每项目标声明：

| 字段 | 含义 |
| --- | --- |
| `rollback` | 可回退的合成模型状态长度；0 表示没有回看能力 |
| `buffer` | 可保存的状态边界条数；0 表示不能保存边界 |
| `conservative` | 能否在获得前瞻保证后推进 |
| `optimistic` | 能否先试算、把尚可能变的动作隔离起来 |
| `show` | 只是展示端，不驱动模拟模型 |

`records.bindings` 可把端显式绑到目标；不写则按同名目标、唯一可驱动目标，
最后按只读约定处理（不回退、不存边界、不试算，只核对已对外显示的凭据）。
换一份 `records.json` 即可换模型/换端约定，规程原样复用。

## 本地协同执行

`src/runtime.mjs`。按记录数组的到达顺序处理，**不做重排**：

- 更晚发生的事件先到时，不因为已算出新状态就结发布；发布先压住
  （`publish_held`），前瞻到达后由 `settleHeld` 正式提交（`late: true`）。
- 已对外显示的正式结果永不改写；之后到达的记录只能得到 `publish_conflict`。
- 试算只依赖到 `dependsThrough` 为止的状态；依赖区间未获证时隔离
  （`preview_isolated`），获证后转为已证；超出边界则拒绝（`preview_rejected`）。
- 无回看能力的端不消费试算（`preview_forbidden`）。
- `pub` 记的是发布动作，`published` 记的是本端已经对外显示的凭据。

### 状态对照

`status(session)` 把两件事分开报告：

- `pending` 为空 = 当前没有待处理事件；
- `watermarks` / `provenStrictlyEarlierThan` = 已获证不会再有严格早于该值的
  事件。horizon 用严格不等：`t < h` 才获证完备；相同数值的多次 horizon 不合并。

`trace(session, signal)` 把一条正式结果追到提交时已经处理完的进度承诺、
实际消息与独立运行编号；`withinDeadline` 对照 `clock.mustReportBy`。

## 入口

```js
import { prepare, execute } from './src/index.mjs';

const prepared = prepare({ source, records });
const { session, outcome } = execute(prepared);
```

`node src/index.mjs` 读取默认资料目录并打印编译摘要与正式结果。
