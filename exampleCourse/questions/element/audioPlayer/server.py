import random


def generate(data):
    data["params"]["random_clip"] = random.choice(["clips/one.wav", "clips/two.wav"])
    clip, direction = random.choice([
        ("north.wav", "north"),
        ("south.wav", "south"),
    ])
    data["params"]["direction_clip"] = clip
    data["correct_answers"]["direction"] = direction
