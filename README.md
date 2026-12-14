# Cloze Space — Global Cloze Mode for Obsidian

An Obsidian desktop plugin that turns selected text in your notes into cloze (fill-in-the-blank) masks anchored to the Markdown source, for active-recall practice without modifying your notes.

More study tools by the author on Xiaohongshu: 皓天科技工作室

---

# 全局填空模式 1.2.0

桌面专用。Markdown 遮罩记录保存在插件数据中，包含笔记路径、原始字符范围、原句、标题和上下文。选中编辑器里的字，运行「选中文字生成挖空」，或点左侧图标框选笔记中的文字。多行框选按文字阅读顺序取两点之间的连续范围。保留原文件的可编辑和可搜索性。

- 遮罩随文本排版移动。改名时更新路径。句子删除、重复无法区分等情况进入「待修复」。在原笔记选中正确文字，再用「用当前选区修复」。部分 Markdown 格式在阅读视图无法与源码逐字对应，可切到编辑视图。
- 在遮罩列表一键轮换纯色、模糊和挖空线。默认模糊，强度 8px。可批量揭示、遮住和删除遮罩。Canvas、数据库、Excalidraw 等非 Markdown 继续使用退出即清除的临时框，可拖边调整大小。
- 点击单个遮罩可揭示或重新遮住。用「揭示或遮住当前笔记的全部挖空」命令或 Alt+R 控制全部。Esc 退出框选。
- 新挖空当天进入到期队列。揭示后可记录「想起」「部分想起」「没想起」，分别在 7、3、1 天后到期。只揭示或跳过不记成绩。
- 可导出遮罩与回忆记录 JSON。删除遮罩和停用插件都不修改 Markdown。旧版只有临时遮罩，首个保存保留旧配置字段。
