# 角色核心认知

每个实例使用独立的文件包，例如 `cognition/linche/`。直接用文本编辑器维护，不在管理后台展示或编辑。整个包采用渐进式加载：**一句自我概括 → 相关主题摘要 → 主动读取详细内容**。

## 文件结构

```text
linche/
  CORE.md                         整个包的入口与一句总摘要
  身份/INDEX.md                    主题概览
  身份/references/生活节奏与个人空间.md
  性格/INDEX.md
  性格/references/说话与倾听.md
  性格/references/犹豫与修正.md
  价值与原则/INDEX.md
  价值与原则/references/诚实与承诺.md
  价值与原则/references/边界与相互尊重.md
  愿望/INDEX.md
  愿望/references/创作与生活的平衡.md
  喜好与审美/INDEX.md
  喜好与审美/references/观看与创作.md
  喜好与审美/references/欣赏与反感.md
  认识与判断/INDEX.md
  认识与判断/references/观察与推测.md
  认识与判断/references/更新看法.md
```

`CORE.md` 的 `summary` 始终进入角色上下文，正文不会自动展开。相关主题只提供摘要线索；角色主动浏览主题、检索或打开文件，才能读到具体内容。即使读了主题入口，也不会把它链接的所有文件同时塞入上下文。

## 如何维护

文件开头为 JSON 元数据，后面为 Markdown 正文：

```markdown
---
{
  "schemaVersion": 1,
  "id": "self.values.honesty",
  "title": "诚实与承诺",
  "summary": "我看重坦诚，也在意自己的承诺能否真正兑现。",
  "scope": "values",
  "kind": "detail",
  "parentId": "self.values",
  "resident": false,
  "recallCues": ["诚实", "承诺", "说谎"],
  "origin": "authored"
}
---
我怎样理解这项原则；遇到冲突时如何权衡；哪些情境需要另作考虑。
```

- 根文件必须是 `CORE.md`，`kind: "package"`，不填写 `parentId`。`summary` 写一句完整概括，不超过 300 字符，不换行。
- 主题入口为 `kind: "topic"`，`parentId` 指向根文件 ID；详细文档为 `kind: "detail"`，`parentId` 指向主题 ID。文件夹服务于人工整理，真实层级由这两个字段确定。
- `id` 在该角色包内唯一；移动文件时保留 ID，并同步修改 Markdown 链接。角色根据 ID 读取文件，也可以通过主题目录查找下级条目。
- `scope` 可选 `identity`、`personality`、`values`、`desires`、`preferences`、`beliefs`、`boundaries`、`other`。
- 仅根摘要常驻；主题和详细文档即使误填 `resident: true` 也不会整批常驻。修改正文时同步检查 `summary` 和 `recallCues`。
- 文件保存后在下一次读取时生效，无需重启。运行中的旧版本回复不会提交，原输入保留等待重新处理。保留 `.initialized` 标记；删除文件不会自动补回。

每份正文最多 24000 字符，整份文件最多 64000 字节；每个角色最多 256 份文档、6 层文件目录。不支持符号链接。缺失根文件、无效父级或重复 ID 会显式报错或排除相应条目，不会退回到全量加载。

## 内容边界

这些文件是人物可以主动回想的自我认识，应使用人物自己的视角。写具体倾向、理由、取舍和例外，避免只有几个形容词，也不要编造已经发生过的经历。作者说明放在包外的产品或开发文档中，不能写进人物可以读取的摘要和正文。

人格通常如何与人相处可以写进核心认知；与某个具体对象现在是什么关系，则依据实际交往、关系状态和记忆。当前心情、正在执行的任务和某次活动的进展也不属于永久人格。林澈的喜好、欣赏与反感沿已有倾向展开，没有为增加文件数随意增加食物、音乐或过往人生细节。

经历形成的新认识仍由后台模型归纳和复核，权威记录留在记忆库；角色可通过同一套只读检索工具访问，后台不会直接改写这些手工维护的文件。

自定义 `--data`（非 `.ssai`）目录保留 `<数据目录>/instances/<实例 ID>/cognition/`，与本项目角色隔离。已有平铺目录继续兼容；新文件包使用 `CORE.md` 入口。完整实现说明见 [核心认知系统](../docs/cognition-system.md)。
