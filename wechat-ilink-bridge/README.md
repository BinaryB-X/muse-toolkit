# WeChat iLink Bridge

微信 iLink（ClawBot）桥接：扫码绑定、长轮询监听、图片收发、引用消息解析（v1.5 修复引用体与 uint64 ID 精度）、批处理防抖、typing、看门狗自愈与心跳巡检。

外部消息唤起带完整记忆与工具的 Muse worker 处理，不走快模型直回。凭证只存本地 state（0600），切勿提交到仓库。

## 运行

```bash
npm install
node src/cli.mjs --help
```

测试：`node --test test/`
