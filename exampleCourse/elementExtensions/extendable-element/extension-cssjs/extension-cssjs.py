import mystace


def render_this_extension(_client_files):
    with open("extension-cssjs.mustache") as f:
        return mystace.render_from_template(f.read(), {}).strip()
