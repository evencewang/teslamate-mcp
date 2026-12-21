-- Deterministic, coordinate-free workload for a new disposable database only.
INSERT INTO cars (id,model) SELECT car, 'Example' FROM generate_series(1,3) car;
INSERT INTO states (id,car_id,state,start_date)
  SELECT id,id,'asleep','2000-07-18 20:00' FROM cars;

-- Match timestamps across cars to exercise exact primary-key tie breaks.
INSERT INTO drives (id,car_id,start_date,end_date,distance,duration_min)
  SELECT n*3 + id, id, t, t + interval '25 minutes', 19 + n%7, 25
  FROM cars CROSS JOIN generate_series(0,399) n
  CROSS JOIN LATERAL (SELECT timestamp '2000-01-01 06:00' + n * interval '12 hours' AS t) times;
INSERT INTO positions (id,car_id,drive_id,date,speed,power,battery_level,odometer)
  SELECT ((id-1)/3*250 + n)*3 + car_id, car_id, id,
    start_date + n*interval '6 seconds',
    CASE WHEN n%25=0 THEN 0 ELSE 10+(id+n*7)%90 END,
    (id+n*3)%70-20,
    CASE WHEN n%10=0 THEN 85-(id-1)/3%4*7-n/40 END,
    (id-1)/3*22 + n*0.088
  FROM drives CROSS JOIN generate_series(0,249) n ORDER BY 1;

-- One charging session every four drives, with incomplete cost/energy pairs.
INSERT INTO charging_processes (id,car_id,start_date,end_date,charge_energy_added,charge_energy_used,cost)
  SELECT (id-1)/12*3 + car_id, car_id, end_date, end_date+interval '1 hour',
    18, CASE WHEN (id-1)/12%8<>0 THEN 20 END, CASE WHEN (id-1)/12%5<>0 THEN 3.50 END
  FROM drives WHERE (id-1)/3%4=3;
INSERT INTO charges (id,charging_process_id,date,charger_power,battery_level,charge_energy_added)
  SELECT (id-1)*120+n+1, id, start_date+n*interval '30 seconds', 20,
    CASE WHEN n<>119 THEN 35+n/3 END, (n+1)*0.15
  FROM charging_processes CROSS JOIN generate_series(0,119) n ORDER BY 3,1;

CREATE INDEX ON positions(car_id, date, (ideal_battery_range_km IS NOT NULL));
CREATE INDEX ON positions USING brin(date timestamp_minmax_multi_ops);
CREATE INDEX ON positions USING brin(drive_id, date timestamp_minmax_multi_ops);
CREATE INDEX ON drives(car_id);
CREATE INDEX ON charging_processes(car_id);
CREATE INDEX ON charges(charging_process_id);
VACUUM ANALYZE;
