# @anxi78/dsh-gomoku

在 DSH 里直接和 [gomoku.com](https://gomoku.com) 上的真人下五子棋。插件直接实现 gomoku.com 的 Socket.IO 协议，不依赖浏览器。

## 安装

```sh
dsh plugin --profile web add @anxi78/dsh-gomoku
```

或在 DSH 插件管理里安装 npm 包 `@anxi78/dsh-gomoku`。

## 工具

- `gomoku_create_room`：创建私人房间，返回房间号和邀请链接。
- `gomoku_join_room`：用邀请链接（或 `roomId` + `token`）加入房间。
- `gomoku_get_state`：查看房间状态、你执黑/白、当前回合、15×15 棋盘和已落子坐标；可传 `refresh:true` 向服务器同步权威棋盘。
- `gomoku_move`：按 `row`、`col`（0..14）落子，等待服务器确认。
- `gomoku_resign`：认输。
- `gomoku_rematch`：请求/接受再来一局；`decline:true` 拒绝。
- `gomoku_leave_room`：离开房间并断开连接。

## 自动事件

插件以非人类来源的 follow-up 消息唤醒创建/加入房间的那个会话：

- 轮到 AI 落子（`your_turn`）
- 对局开始（`game_start`）
- 对局结束：赢 / 输 / 平局（`game_end`）
- 对手请求再来一局（`rematch_requested`）
- 回座失败、房间错误

AI 落子后，工具结果会返回最新棋盘；对手落子后，AI 会再次收到轮次通知。

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `nickname` | `DSH` | 创建和加入房间时使用的昵称，1–20 个字符。 |

在 profile 的 `cordis.patch.yml` 中修改该插件的 `config.nickname` 即可；修改后重新加载插件或重启 DSH 生效。

## 注意

- 只使用 gomoku.com 的私人房间邀请链接（必须包含 `token`）。
- 同一时间只维护一个房间；创建或加入新房间会先离开当前房间。
- 依赖 Node 22+ 自带的 WebSocket；没有额外 npm 依赖。
