# Snag — web app in public/, 7TV Emotes Search Raycast extension in seventv-search/

# List the recipes
default:
    @just --list

# Serve the web app. localhost is mandatory: the Clipboard API refuses file://
serve port="8000":
    python3 -m http.server -d public {{port}}

install:
    cd seventv-search && npm install

# Install the extension into Raycast and rebuild on every save
dev: install
    cd seventv-search && npm run dev

# Type-check and bundle the extension
build: install
    cd seventv-search && npx tsc --noEmit && npm run build

test: install
    node --test public/snag.test.mjs
    cd seventv-search && npm test

lint: install
    cd seventv-search && npm run fix-lint

# Drop everything regenerable
clean:
    rm -rf seventv-search/node_modules seventv-search/dist seventv-search/raycast-env.d.ts
