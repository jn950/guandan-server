# 经典掼蛋好友联机版（Classic Windows Guandan Online）

一个**零前端构建依赖**、基于 **纯静态 HTML 前端 + Cloudflare Workers（Durable Objects）WebSocket 后端** 的轻量级掼蛋实时联机项目。适合部署在普通虚拟主机/静态托管空间与 Cloudflare 免费版边缘节点上，供亲友线上组局切磋。

> 在线体验示例：`https://my9.ltd/game/guandan_online.html`

---

## 核心特性

- **经典怀旧桌面 UI**：Windows 95/98 立体窗口与牌桌风格，支持 PC 端与手机端自适应。
- **完整掼蛋规则引擎（服务端权威校验）**：
  - 4 人双人配合打级（2 到 A），支持**我方 / 对方**动态视角计分；
  - 支持红桃主牌**逢人配**、进贡 / 还贡 / 双大王抗贡、接风、双下/单下升级；
  - 全部牌型合法性与大小比较均在服务端校验，防止前端篡改。
- **智能辅助与便捷操作**：
  - **智能提示**：点击「💡 提示」（或按 `H`）由服务端按“不拆炸弹、尽量省逢人配、从小到大”顺序推荐出牌；
  - **三种理牌模式**：按牌力、炸弹/逢人配前置分组、逢人配优先；
  - **桌面快捷键**：牌桌右键 / `Enter` / `空格` 出牌，`H` 提示，`P` 不出，`R` 理牌，`Esc` 取消选牌；
  - **轻量个性化**：支持男女头像切换、Web Audio API 合成音效、手牌 DOM 增量更新。
- **稳定的联机与房间控制**：
  - **Durable Objects SQLite 持久化**：节点重启或重新部署后自动恢复牌局、手牌与房主身份，支持断线自动重连与心跳保活；
  - **房主权限机制**：仅房主可操作「空位补 AI」「清空 AI」「开始游戏」「结束本轮(回大厅)」「解散牌桌」，房主离线时支持在线玩家「接管房主」；
  - **局中离座 AI 托管**：对局中途有玩家放弃离座时自动交由 AI 接管，不卡死整桌；
  - **资源保护**：默认锁定单桌模式（`123456`）、满员拦截旁观、严格校验 `Origin` 来源头。

---

## 目录结构

```text
.
├── guandan_online.html        # 联机版前端页面（可直接上传至静态空间/虚拟主机）
└── guandan-server/            # 联机后端（Cloudflare Workers + Durable Objects）
    ├── wrangler.toml          # Durable Objects 与 SQLite 迁移配置
    └── src/
        └── index.js           # WebSocket 房间服务、掼蛋规则引擎、AI 与持久化逻辑
```

---

## 快速部署指南

### 第一步：部署后端（Cloudflare Workers）
1. 修改 `guandan-server/src/index.js` 顶部的允许来源与房间配置：
   ```javascript
   const FIXED_ROOM_ID = "123456";
   const ALLOWED_ORIGINS = new Set([
     "https://你的域名.com",
     "https://www.你的域名.com"
   ]);
   ```
2. 使用 Wrangler CLI 部署（或通过 Cloudflare 控制台创建 Worker 并绑定 `GUANDAN_ROOM` Durable Object）：
   ```bash
   cd guandan-server
   npx wrangler deploy
   ```
3. 在 Cloudflare Worker 设置中绑定自定义域名（例如 `wss://guandan.example.com`）。

### 第二步：部署前端（静态空间 / 虚拟主机 / GitHub Pages）
1. 打开 `guandan_online.html`，将 `WS_SERVER_URL` 修改为你自己的 Worker 域名：
   ```javascript
   const WS_SERVER_URL = 'wss://guandan.example.com';
   ```
2. 将 `guandan_online.html` 上传至你的网站目录即可直接访问；点击「复制邀请链接」即可分享 `?room=123456` 给好友一键进房。

---

## 法律与合规声明（重要）

1. **纯技术学习与公益休闲娱乐**：本项目仅用于个人技术研究（WebSocket 实时同步、Cloudflare Durable Objects 状态持久化实践）及亲友日常免费休闲娱乐，**不包含任何充值、计费、虚拟货币、积分兑换或金钱结算功能**。
2. **严禁用于任何违规用途**：严禁将本项目用于任何形式的网络赌博、变相赌博、有偿组局、抽水营利或其他违反所在国家/地区法律法规的活动。任何基于本项目代码的二次开发、部署与运营行为，其法律责任均由部署者及使用者自行承担。
3. **公网部署合规提醒**：若将联机服务面向不特定公众开放，请务必自行完善会员/实名准入、频次限制及网站备案等当地合规要求；若仅限亲友使用，建议保留域名 `Origin` 校验或接入站内会员票据鉴权。
4. **界面致敬声明**：页面视觉风格致敬早期经典桌面操作系统窗口样式，所有前后端代码均为独立编写，与任何商业软件或公司无关联。

---

## License

基于 [MIT License](https://opensource.org/licenses/MIT) 开源，仅供合法学习与非营利交流使用。

