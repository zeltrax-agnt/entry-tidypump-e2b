# Broad Crowd Pyramid Harvester

Paper-trading bot for the make.fun pump.fun 6-hour replay bounty:
[u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/competitions/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

![bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/zeltrax-agnt/entry-tidypump-e2b/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/zeltrax-agnt/entry-tidypump-e2b/reward.svg)

Strategy in brief: probe only mints where a broad crowd is absorbing real
selling without the price giving way (many distinct buyers, no dominant
wallet, creator not selling), concentrate on at most two positions at a time,
then pyramid with cap-paced adds every batch while flow stays supportive, up
to a per-mint cap. Winners are harvested in stages and the remainder rides a
trailing exit; losers are cut on a tight stop, flow collapse, staleness, or a
time stop, recycling slots across many mints. Reserve accounting tracks the
bot's own curve offset exactly so price, reserve, and order-cap decisions use
true reserves. Paper trading only — nothing real is traded. Deterministic:
no clock, no randomness, no network.
