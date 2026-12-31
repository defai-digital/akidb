select 'cedar' as workspace_id, 'c' || i as id, case i when 1 then null else 'r' || (i % 3) end as region from generate_series(0, 4) t(i)
