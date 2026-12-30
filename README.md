# adaptive-context-window

DeepSeek Harness（DSH）插件（`@local/adaptive-context-window`）：从服务商的实际用量与拒绝记录中学习一条路由真实的输入窗口，并把压缩（compaction）触发点移动到与之一致的位置。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

## 要解决的问题

`dsh-compaction-basic` 依据 LLM 适配器**声明**的路由容量加上固定预留量（`W × ratio` 对比 `W − O − headroom`）来决定何时压缩。对于自托管模型，声明的数字只是一个假设：

- 服务器实际提供的窗口可能更小；
- 其拒绝措辞可能不会映射到 `CONTEXT_WINDOW_EXCEEDED`；
- 固定的 `headroomTokens` 预留量会在比例触发器到来之前，过早地挤占小窗口。

## 它做了什么

本插件是一个**策略叠加层**，不是第二个压缩引擎。它增加了：

1. **每会话的学习窗口** —— 一个投影单元（projection unit）折叠持久化日志：服务器实际接受的部分（provider usage 总量）与拒绝的部分（被归类为上下文超限的失败，包括适配器不认识的措辞），并按路由分键存储，会话中途切换模型时证据不会跨窗口携带。
2. **基于学习窗口重算的触发点与保留尾部**，包括：
   - 窗口比例化的 headroom（`headroomRatio`），固定预留量不再主导小窗口；
   - 溢出递增的安全边际（`marginStepTokens`，上限 `maxSafetyMarginTokens`），随拒绝累积而收紧。
3. **证据 TTL**（`evidenceTtlEvents`）—— 从旧拒绝学到的上限，在服务器配置可能已变之后停止继续生效。
4. **未分类拒绝的恢复路径** —— 通过同一个后端做一次缩减，仅当 surface 替换世代（generation）前进后才重试。

它自身不发起任何模型调用，也不直接改写 surface。每次替换都经过压缩服务（compaction service），后端的 bracket 事务、持久锁和缩减校验仍然是 surface 的唯一所有者。

两条规则保证它不会变成第二个决策者：

- 服务通过 `agent.ctx` 解析，插件使用的始终是 agent 自身策略所使用的同一个实例，绝不并行另开一个；
- 在 `onlyWhenLearned`（默认开启）下，只要插件没有后端所不知道的额外信息，就把决定权交还后端。每个步边界上恰好由两者之一行动：学习线更低时是插件，否则是后端。

## 配置

挂在 host 平面（按路由的策略，而非 preset）。`cordis.patch.yml` 中随附的默认值：

| 选项 | 默认值 | 含义 |
|---|---|---|
| `providers` | `[localllm, local-llm]` | 本策略适用的 provider 名；`*` 结尾表示前缀匹配 |
| `thresholdRatio` | `0.8` | 触发压缩的学习窗口占比 |
| `retainRatio` | `0.16` | 压缩后保留的窗口占比 |
| `headroomTokens` | `65536` | 固定预留 token 数 |
| `headroomRatio` | `0.0625` | headroom 取 `min(headroomTokens, effective × headroomRatio)` |
| `safetyMarginTokens` | `4096` | 学习上限之下的初始安全边际 |
| `marginStepTokens` | `2048` | 每次观测到溢出时收紧的边际量 |
| `maxSafetyMarginTokens` | `32768` | 递增边际的上限 |
| `evidenceTtlEvents` | `0` | 学习证据在多少个事件后过期（`0` = 永不过期） |
| `onlyWhenLearned` | `true` | 尚未学到任何信息时让位于后端 |
| `logDecisions` | `true` | 记录策略决策日志 |

## 安装

将插件复制到你的 DSH profile 插件目录（或从 host 树中引用）并启用；插件自带 `dsh.bundle.patch`（`cordis.patch.yml`），会重新启用 `compaction-basic` 与 `compaction-tool-result-pruner` 作为回退，并插入本策略。同时自带 Web 客户端设置页（`client.js`），提供 `en`/`zh` 双语言。

## 目录结构

```
index.js          # host 侧策略插件（投影单元 + 触发点重算）
client.js         # Web 客户端插件（设置界面）
cordis.patch.yml  # host 平面补丁：provider 列表与调优参数
locale/           # en.json / zh.json 客户端文案
icon.svg          # 插件图标
```