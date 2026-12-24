# V1 数据契约

每个输入目录只对应一个店铺、一种币种。UTF-8（可带 BOM）逗号分隔 CSV，支持引号、双引号转义和引号内换行。首行为英文列名；金额用小数点、不带币种和千分位，例如 `1234.56`，不能用 `1.234,56`。空白不是 0。多余列会忽略，不纳入报告；请不要提供买家姓名、联系方式、地址等非必要数据。

## config.json（必需）

```json
{
  "schema_version": 1,
  "store_id": "your-store",
  "platform": "generic",
  "currency": "BRL",
  "timezone": "America/Sao_Paulo",
  "attribution_note": "平台广告归因窗口与导出时间；数据是否已成熟",
  "demo": false,
  "thresholds": {"min_clicks": 30, "min_orders": 3, "stock_buffer_days": 3}
}
```

`store_id/platform/currency/timezone/attribution_note` 必填；示例只是格式。`currency` 为三位大写币种代码；`timezone` 为有效 IANA 时区。所有 CSV 的 `date` 已转换为该店铺业务日期（YYYY-MM-DD），程序不猜时区、不自行转换。默认阈值是复核提醒条件，不是平台规则或统计检验。

阈值可选 `ctr_watch`（0~1），只有明确设置才做低点击率提醒。`min_clicks`、`min_orders` 为正整数，`stock_buffer_days` 为非负数。不应把其他店铺的阈值原样沿用。

## ads.csv（可选，日 × 广告组 × SKU）

必需列：`date,campaign_id,sku,currency,impressions,clicks,orders,units,sales,spend`

- `orders` 是该 SKU 在该广告组下的归因订单计数；`units` 为成交件数，不能用订单数冒充件数。多 SKU 同一订单会分别计数，因此总和标为“SKU 订单计数”，不是去重店铺订单数。
- `sales` 为相同归因范围内的商品销售额，已扣折扣；退款与税费需与成本口径一致。`spend` 为同范围广告费用。归因窗口、退款口径及未成熟数据写在 attribution_note。
- 展示/点击/订单/件数为非负整数；金额为非负数。只接受标准化日汇总，退款产生负数的报表需先确认处理口径。`date+campaign_id+sku` 重复即报错，不自动叠加重复导出。
- 零订单且有销售额/件数视为不一致并报错；订单与点击的归因可能跨日，订单高于点击仅提醒核对，不强行截断。

计算：CTR=clicks/impressions；CVR=orders/clicks；CPC=spend/clicks；ROAS=sales/spend；ACoS=spend/sales。分母为零返回 null。总指标使用总分子/总分母，而非行指标平均。

## products.csv（可选，每 SKU 一行）

必需列：`sku,name,currency,unit_non_ad_cost,cost_complete,cost_as_of,content_language,verified_facts`

- `unit_non_ad_cost` 是每件综合非广告成本，按实际成交价格核算：采购、头尾程、履约、平台费用、税费、退货损耗等；同一费用不得重复计算。固定管理费用若未分摊，报告自然不代表净利润。
- `cost_complete` 只能为 true/false；true 时成本与 `cost_as_of` 必填。false 或 SKU 缺失时不计算贡献与盈亏线。成本日期不得晚于巡检日期；成本时点会随报告展示，过旧成本需人工复核。
- 广告前贡献=sales−units×unit_non_ad_cost；广告后贡献=广告前贡献−spend。盈亏线 ROAS=sales/广告前贡献，仅在前贡献>0 且 sales>0 时有有限值。零单已消耗广告费时仍记录负贡献，不伪造盈亏线。
- `verified_facts` 是经用户确认的真实事实，使用 `|` 分隔，例如 `容量 20000mAh|包装含充电线，不含充电器`。仅来自评论的说法不能作为产品事实。`content_language` 标记事实文本语言，例如 zh-CN、pt-BR。

## inventory.csv（可选，当日库存快照）

必需列：`date,sku,available_units,avg_daily_units,lead_time_days`

`available_units` 是可售库存（已扣锁定/不可售库存），非负整数。`avg_daily_units` 是同 SKU 全渠道历史日均销量（说明统计周期），非负数，不用广告销量代替；`lead_time_days` 为补货所需天数，非负数。覆盖天数=可售库存/日均销量；低于补货天数+缓冲天数时提醒复核。日均销量 0 时覆盖天数不适用，不能据此判定库存安全。`date+sku` 不重复。

## reviews.csv（可选）

必需列：`review_id,date,sku,rating,text`

rating 为 1~5 整数，review_id 全文件唯一。仅分析所选日期记录，重复 ID 报错。关键词初筛支持少量中文、英文、葡文词根；未命中进入“其他”，并不表示无问题。每条可命中多个主题，主题计数不可加总当成评论总数。评分≤3只表示需复核，不自动判定根因。

至少提供 ads/inventory/reviews 中一张。缺失文件和当日没有记录分别标记；任一输入格式错误整次运行失败，不悄悄丢行。其他日期行会计数为“本日未选中”。文件摘要用于确认输入版本，不上传数据。
