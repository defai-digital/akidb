select 'cedar' as workspace_id, i as order_id,
  case i % 7 when 0 then null when 1 then 'orphan' else 'c' || (i % 5) end as customer_id,
  timestamp '2025-01-05 10:00:00' + to_days((i * 13) % 700) as ordered_at,
  case when i % 11 = 0 then null else cast((i * 37 % 1000) / 4 as decimal(24,2)) end as amount,
  case when i % 6 = 0 then null else i % 4 end as quantity,
  case i % 4 when 0 then 'void' when 1 then 'paid' when 2 then 'paid' else 'it''s open' end as status
from generate_series(1, 400) t(i)
