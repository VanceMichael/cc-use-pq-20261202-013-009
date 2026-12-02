# 算力租用与用量结算台

面向租用方、机房供应商和财务的本地后端。租用方选定资源规格、租用时段和费用上限，服务用短期报价保留名额。企业接受后才承诺资金。供应方登记实际执行与用量，财务按已确认的价格和实报用量结算。示例使用合成数据。

## 运行

使用 Node.js 20 或更新版本及 npm 锁文件。依赖已安装后运行 `npm run build`、`npm start`，默认监听本机 3000 端口。可用 `PORT` 指定端口，用 `DESK_FILE` 指定本地状态文件。每个文件由一个服务进程管理，支持同进程并发请求和重启恢复。可以用 `npm test` 执行业务测试，用 `npm run demo` 执行一次真实 HTTP 办理流程，演示数据保存在临时目录。

本机可信调用端提供 `X-Desk-Role` 与 `X-Desk-User`。角色为 dispatcher、supplier、tenant、finance。独立业务系统如需公开访问，可以在有身份验证的可信网关后接入。每个写请求使用 JSON 并提供 `Idempotency-Key`，重试时保持相同角色、编号和内容。响应有 `result` 与 `revision`，写请求另有 `replayed`。失败响应包含 `code` 和 `message`。时间输入用 UTC 整分钟，如 `2026-12-10T12:00:00Z`，输出时间使用 Unix 分钟。时段含起点、截止时刻不计。金额以分为单位，资源用量以设备数乘分钟记录。

## 办理入口

| 办理内容 | 入口 | 准备或结果 |
| --- | --- | --- |
| 资源与价格 | `POST /pools`、`POST /pools/{id}/tariffs` | 按供应方、区域和规格登记库存与生效价目。一个价目覆盖完整报价窗口。 |
| 库存与计划 | `GET /market`、`GET /market/alternatives`、`GET /pools/{id}/forecast` | 可按连续时段查可租库存。推荐同时检查价目、费用上限与付款能力。 |
| 机构维护 | `POST /pools/{id}/maintenance`、`POST /pools/{id}/state` | 有正式占用的维护申请被拒绝，受影响且未签的报价撤回。停止接单后，已确认的订单仍可开始。 |
| 故障 | `POST /pools/{id}/incidents`、`POST /orders/{id}/close-fault` | 故障暂停报价和启动，可用故障时刻关闭受影响订单。保留前段有效实报用量，免办理费。 |
| 资金 | `POST /wallets`、`POST /wallets/{tenant}/credit`、`POST /vouchers` | 算力券限企业、地区与期限。确认时先承诺券额，再承诺账户余额。 |
| 报价和确认 | `POST /quotes`、`POST /quotes/{id}/confirm` | 确认重新校验资金、报价时效及库存。之后的价目替换和撤券不改变已确认承诺。 |
| 启停和回报 | `POST /orders/{id}/activate`、`POST /orders/{id}/close-service`、`POST /orders/{id}/readings` | 可乱序回报，区间不能重叠。空闲时间也以零用量回报。 |
| 批量回报 | `POST /meter-reports`、`GET /meter-reports/missing` | 同一供应商批量送达，出现无效项时整批退回。可查看已经结束而尚未送达的区间。 |
| 财务 | `POST /orders/{id}/invoice`、`GET /invoices/{receipt}`、`GET /operations/reconcile` | 完整计量后按实付扣款并释放剩余预留。可分别按回单、钱包和供应方对账。 |
| 审计与待办 | `GET /quotes/{id}/history`、`GET /operations/audit`、`GET /operations/pending` | 回查报价、确认、实际履约、计量、回单以及下一步操作。 |

停止服务后可以继续补送该次实际租用内的计量。只要回报还有空档，财务不能结算。已预约但未到场的订单按原价目收取办理费，服务开始前取消按原价目的取消费结算。故障登记发生前已接收跨越故障时刻的回报时，需要先核对回报，故障结单入口会返回冲突。已结订单保留原回单。

成功写入通过本地带校验和的快照落盘，报价、库存、资金和用量同一事务保存。失败写入不会留下部分状态。运行时遇到损坏文件会报告错误，以便保留原有数据排查。
