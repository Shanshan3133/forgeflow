FROM python:3.12-slim
RUN pip install --no-cache-dir "psycopg[binary]>=3.2,<4" "redis>=5,<7" "prometheus-client>=0.21,<1" "boto3>=1.35,<2"
COPY worker.py /app/worker.py
USER 65534
CMD ["python","-u","/app/worker.py"]
