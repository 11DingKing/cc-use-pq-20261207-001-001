# Venue Entry 演出候场准入

Venue Entry 为演出开售前后的真实排队与下游结算容量提供安全边界。登记方给每位已核验的参与者一份场次凭据。参与者可反复查询自己的排位，网关按服务器实际登记顺序放行，并同时管住有效准入凭据、已启动结算及滚动发放频率。持有准入凭据的参与者可实际发起一笔结算，可信接入方接手后回报结果。项目内的结算处理器仅模拟接收结果，不售票、不处理资金。

## 运行

运行时固定为 Node.js 22.23.4 和 npm 10.9.9，依赖内置 SQLite、HTTP 和密码工具。`npm test` 执行业务断言。`npm run build` 检查 JavaScript 语法。`npm run acceptance` 使用本地合成参与者、可信接入方和独立处理器验证真实请求、重复领取、暂停、确认丢失、重启和排位推进。

为服务进程设置 `VENUE_MASTER_KEY` 与 `VENUE_ADMIN_TOKEN`。前者为随机 32 字节 base64url，后者为独立随机的至少 32 字符 base64url。两者须通过进程管理器安全传入，重启同一数据库要提供原值。`VENUE_DB` 默认为 venue.sqlite，`VENUE_PORT` 默认为 8080。`VENUE_TICK_MS` 默认每秒扫描一批开放场次，设置为 0 可由运营员显式推进。服务使用 `npm start` 启动并只绑定 127.0.0.1。跨机连接通过可信的 HTTPS 反向代理，关闭对凭据和正文的访问日志。进程内限频用于抑制单个凭据的重复刷新，部署时配合入口连接限制以保护整个服务。保持服务器时钟稳定，确保数据库和 WAL 文件仅由相应账号访问。

接口时间为 Unix 毫秒。场次与请求标识由小写字母、数字和连字符组成，以字母开头，至多 48 字符。调用方发送 `Authorization: Bearer` 和相应角色凭据，JSON 操作需要 `Content-Type: application/json`。凭据只在登记响应中出现一次，经安全渠道交给有权使用者。

## 场次与候场

| 身份 | 方法和接口 | 入参、效果 |
| --- | --- | --- |
| 管理员 | POST /v1/staff | name、role，角色为 registrar、operator、worker、auditor 之一 |
| 管理员 | POST /v1/staff/{name}/disable | 停用人员，已认领但仍未处理的结算须先处置 |
| 运营 | POST /v1/events | event、title、opensAt、closesAt、capacity、pace、intervalMs、permitMs |
| 运营 | POST /v1/events/{id}/limits | expectedVersion、capacity、pace、intervalMs |
| 运营 | POST /v1/events/{id}/gate | expectedVersion、action 为 pause 或 resume、reason |
| 登记员 | POST /v1/events/{id}/registrations | registration 为已通过外部核验的高熵引用，登记为场次独立假名 |
| 登记员 | POST /v1/events/{id}/registrations/{subject}/suspend | 停参与者凭据、排位与未用准入，已开始的结算继续留痕 |
| 参与者 | GET /v1/events/{id} | 自己所属的场次及开放状态 |
| 参与者 | POST /v1/events/{id}/join | 创建或查回该人已有的唯一排位 |
| 参与者 | GET /v1/events/{id}/turn | 查询自己的排位、此前仍等待人数，有效时返回准入凭据 |
| 参与者 | DELETE /v1/events/{id}/turn | 自行退出，立即失去未使用的准入 |
| 运营 | POST /v1/events/{id}/advance | limit 可选，最多发放 100 个准入 |
| 运营或审计 | GET /v1/events/{id}/summary、/preview | 真实占用、限频、开放状态与可发数量 |

现场提前登记不等于提早结算。开售前只排队；场次暂停期间可继续入队但不发新准入。发放顺序按服务器写入的排位前进，客户端可用查询了解自己的状态。凭据以场次、真实账户、排位、发放世代和期限为边界。过期和退出后该排位终结。暂停或调整容量保留已发凭据至原期限，场次截止前均可使用；常规限额减少后的暂时超额只阻止新发放。过期或退出释放在途容量，但该次发放在原滚动窗口内继续计数。频繁刷新返回 429 和 Retry-After，等待后查询不会改变排位。

## 结算交接

| 身份 | 方法和接口 | 入参、效果 |
| --- | --- | --- |
| 参与者 | POST /v1/events/{id}/checkouts | permit、request，使用同一凭据和请求标识重试会获得同一结算 |
| 参与者 | GET /v1/events/{id}/checkouts/{checkout} | 查看自己的结算状态 |
| 接入方 | GET /v1/events/{id}/work | 待认领或自己先前已认领的未完成结算 |
| 接入方 | POST /v1/events/{id}/work | checkout，认领并获取与本次办理相符的令牌 |
| 接入方 | POST /v1/work/{checkout}/release | token、reason。仅在确认未调用外部处理时使用 |
| 接入方 | POST /v1/work/{checkout}/outcome | token、outcome 为 accepted 或 declined、唯一 reference |
| 运营 | GET /v1/events/{id}/review | 查认领超过 30 秒仍未结算的条目 |
| 运营 | POST /v1/events/{id}/review/{checkout} | severity 为 waiting_worker 或 pending_processor、detail，仅记录复核情况 |
| 运营或审计 | GET /v1/events/{id}/trace/{turn} | 查队列、发放和结算的关联 |
| 审计 | GET /v1/journal、/v1/events/{id}/history | after 和 limit 分页，查看历史决定，不返回凭据 |
| 审计 | GET /v1/integrity | 校验带密钥的审计链以及各种状态、占用和结算承诺 |

准入兑现、开始结算和占用转移在同一个事务中发生。未收到结论的结算继续占用容量，认领超时只提示人工复核。外部调用结果不确定时，应由原接入方按同一结算标识向有幂等能力的处理方重取结果。最终结果入库才释放余量。精确重复的回报返回原结果，不产生第二份结算。

可使用 `node gateway/client/cli.js` 操作候场及结算演示。设置 `VENUE_GATEWAY` 和 `VENUE_ACTOR_TOKEN`。命令参数为动作、场次，再按动作需要填写数据。join 进入候场，turn 查询。checkout 另外接收请求标识及保存准入响应的 JSON 文件，checkout-status 另外接收结算标识。运营可使用 advance 和 summary。worker 使用 work 并提供两个不同的 SQLite 文件，分别保存接入方耐久的任务进度和本地模拟处理器的幂等结果。应在受保护目录中为同一接入方保留其 SQLite 文件。响应丢失后重运行该动作会优先补报保存的结果。模拟处理统一接受请求，标识以 decline- 开头的合成请求返回拒绝。

审计链校验历史内容及顺序，建议在独立介质留存末端承诺，以检查整个尾部丢失。检查状态和审计正常后才开放服务。
