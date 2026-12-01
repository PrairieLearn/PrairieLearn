import random


def generate(data):
    clip, direction = random.choice([
        ("north.wav", "north"),
        ("south.wav", "south"),
    ])
    data["params"]["direction_clip"] = clip
    data["correct_answers"]["direction"] = direction
