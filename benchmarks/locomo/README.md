# LoCoMo 题库勘误

勘误版基于 LoCoMo 提交 `3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376`。每条记录用样本 ID 和从零开始的题目序号定位，附有改前改后的字段和对话依据。导入时核对原始题库的 SHA-256 及待更正字段。 [勘误表](corrections.json)

```sh
node benchmarks/locomo/apply-corrections.mjs locomo10.json locomo10-corrected-v2.json
```

报告使用 `LoCoMo full categories 1-4 (corrections v2)` 标注这套题库。对照分数时，两轮应使用同一版题库。2026 年 11 月 1 日的发布报告可用当时的原题复核。 [历史评测报告](2026-11-01/README.md)
