# Part1 合约站点迁移与回退

新增结构后，旧主档仍可通过兼容接口读取。后台新建合约使用站点和签约期模型。历史迁移按主档逐个启用，使用唯一批次 ID。以下命令用于本地或隔离测试库的合成数据。

## 迁移

先在事务中试跑，检查主档、站点、签约期和设备关联的归属，再回滚试跑。

```sql
BEGIN;
SELECT migrate_contract_site_scope('local-contract-id', 'local-batch-id');
SELECT id, status, site_scoped, version FROM contracts WHERE id = 'local-contract-id';
SELECT id, start_at, end_at, status FROM contract_terms WHERE contract_id = 'local-contract-id';
SELECT id, customer_id, region, subregion FROM sites WHERE contract_id = 'local-contract-id';
SELECT id, site_id, term_id, status FROM contract_devices WHERE contract_id = 'local-contract-id';
ROLLBACK;
```

测试批次复核通过后，可使用相同调用重新执行并提交事务。没有设备历史但已人工核实归属的站点，可作为第三个参数传入，例如 `ARRAY['local-site-id']`。

迁移根据设备分配历史核实每条商业关联的站点。归属无法证明、一客多约、超出原签约期、终止审计缺失进入人工复核，原记录仍通过兼容路径读取。有明确终止审计的旧合约使用审计记录的时间和原因，超出终止时间的开放关联随批次闭合，原值登记在回退记录中。已签旧期的快照字段为空。原合约、站点、设备关联、分配历史和审计 ID 保留。

## 回退

在该主档的业务写入暂停后，以原批次 ID 回退并读回检查。

```sql
BEGIN;
SELECT rollback_contract_site_scope('local-contract-id', 'local-batch-id');
SELECT id, status, site_scoped, version FROM contracts WHERE id = 'local-contract-id';
SELECT id, site_id, term_id, status FROM contract_devices WHERE contract_id = 'local-contract-id';
COMMIT;
```

回退撤销该批次的站点和签约期关联，保留历史 ID 和批次记录。版本只递增，旧页面应刷新后再写入。合约、签约期、站点、相关设备或关联在迁移后有变更时，自动回退会拒绝，保留这些写入供人工复核。回退完成后，可用新的批次 ID 重迁。

## 本地回归

```sh
pnpm exec vitest run apps/cloud-api/test/admin-contract-part1.test.ts
pnpm check:migrations
```
