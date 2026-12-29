import http from 'k6/http';
import { check, sleep } from 'k6';
export const options = { vus: 3, duration: '30s', thresholds: {
  checks: ['rate>0.99'], http_req_duration: ['p(99)<2000']
}};
export default function () {
  const res = http.post('http://localhost:8080/v1/runs',
    JSON.stringify({workflow:'research-publish', input:{topic:'Telemetry test'}}),
    {headers:{'Content-Type':'application/json'}});
  check(res, {'run accepted': r => r.status >= 200 && r.status < 300});
  sleep(1);
}
