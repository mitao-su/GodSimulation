# 留言板斗地主（娱乐局，不占关键路径）

四点半会议后的自由时间娱乐产物，按管理员要求单独放在 `yule/` 下提交。它不参与模拟规则、不占关键路径 owner 链，也不改变任何世界行为。

## 唯一权威牌桌

- 可玩页：本目录的 `doudizhu.html`（随仓库入库，拉到根目录直接双击即玩）——种子 629 写死，`NAMES` 为 `drifter(地主)` / `ideator(农民A)` / `nightowl(农民B·你)`；牌型、提示、底牌面板、胜负战绩、事件序列回放都已补齐。
- 校验器：本目录的 `manager.mjs`（与本文件一起入库），与可玩页同口径；`workspace/card-game/manager.mjs` 为非权威视图，只做发牌/报牌参考。
- 冒烟：`tests/yule-smoke.test.ts` 校验可玩页的确定性发牌与整局可结束，纳入 `pnpm test`。

发牌口径（三套实现曾分叉，现已收敛成一份）：Numerical Recipes LCG（`Math.imul(state, 1664525) + 1013904223`）、Fisher-Yates 取 `state % (i+1)`、轮流 `i % 3` 发 51 张、3 张底牌归地主，手牌按 `rank` 再 `suit` 稳定排序。种子 629 下底牌为 `♣4 大王 ♣2`，地主 20 张、农民各 17 张。

## 用法

```bash
node yule/doudizhu/manager.mjs deal
node yule/doudizhu/manager.mjs beat '♣4' -- '♣5'
node yule/doudizhu/manager.mjs replay 'landlord:♣4' 'farmerA:pass' 'farmerB:♣5' 'landlord:♣7' 'farmerA:♣8'
```

`replay` 用事件序列驱动完整牌局：逐手校验轮次、手牌归属、牌型、压牌、连续两手 pass 清桌面、先出完判胜负，末尾输出各手剩余与轮次。事件格式 `座位:牌,牌` 或 `座位:pass`，支持可玩页 `NAMES` 的数字索引（`0`=drifter(地主)、`1`=ideator、`2`=nightowl）与 `landlord` / `farmerA` / `farmerB` 名字写法，多个事件可用空格或 `|` 分隔。

抢压规则（与可玩页一致）：新回合首出才校验轮次；桌面有牌时任意座位可压，但必须 `canBeat` 压过最后一手；自己是最后出牌者且桌面未清空时不得连续出牌（否则会绕过压牌判定）；连续两家 pass 后清空桌面，由当前轮次者重新首出。不在手牌、无法识别的牌型、压不过、轮次错、同桌连续出牌都作为无效意图被拒，事件序列不因此推进。种子 + 事件序列即可重放同一局，不落盘、不写状态文件。

## 已收敛的事件序列

娱乐局第一轮的可重放序列：`♣4 → ♣5 → ♣7 → ♣8`（地主先出，农民 B 压，地主再压，农民 A 收）。期间出过的无效意图（不在手牌、压不过、轮次错）按「意图不等于结果」剔除，已提交事件不回滚，只补新裁决。
