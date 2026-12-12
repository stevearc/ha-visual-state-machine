COMPOSE := docker compose -f dev/docker-compose.yml
DEPLOY_HOST ?= root@192.168.50.24

.PHONY: dev build watch up down restart logs onboard typecheck test demo deploy

## dev: start the dev HA, set it up on first run, then rebuild the panel on every change
dev: frontend/node_modules build up onboard watch

frontend/node_modules: frontend/package.json
	cd frontend && npm install
	touch $@

## build: build the panel once
build: frontend/node_modules
	cd frontend && npm run build

## watch: rebuild the panel on every change (refresh the browser to see it)
watch:
	cd frontend && npm run watch

## up / down: start or stop the dev HA at http://localhost:8123 (login dev / dev)
up:
	$(COMPOSE) up -d

down:
	$(COMPOSE) down

## restart: restart the dev HA after changing Python code
restart:
	$(COMPOSE) restart homeassistant
	./scripts/hadev.py wait

logs:
	$(COMPOSE) logs -f --tail=100 homeassistant

onboard:
	./scripts/hadev.py onboard

typecheck:
	cd frontend && npx tsc --noEmit

## test: backend smoke test and browser test, against the running dev HA
test: build
	./scripts/smoke_test.py
	node scripts/ui_test.mjs

## demo: add the sample machines to the dev HA: "Hall light" and "Living room climate"
demo:
	./scripts/demo_machine.py
	./scripts/demo_thermostat.py

## deploy: build the panel, copy the integration to a real HA (DEPLOY_HOST, via the Terminal & SSH add-on) and restart it
deploy: build
	tar -C custom_components --exclude=__pycache__ -cf - state_machine \
	  | ssh $(DEPLOY_HOST) 'rm -rf /config/custom_components/state_machine \
	    && mkdir -p /config/custom_components \
	    && tar -C /config/custom_components -xf - \
	    && ha core restart'
