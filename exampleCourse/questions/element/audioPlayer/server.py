import io
import math
import random
import struct
import wave


def generate(data):
    data["params"]["random_clip"] = random.choice(["clips/one.wav", "clips/two.wav"])
    clip, direction = random.choice([
        ("north.wav", "north"),
        ("south.wav", "south"),
    ])
    data["params"]["direction_clip"] = clip
    data["correct_answers"]["direction"] = direction


def file(data):
    if data["filename"] == "tone.wav":
        sample_rate = 16000
        samples = bytearray()
        for i in range(sample_rate):
            # Fade both ends of the tone to avoid clicks.
            envelope = min(1, i / 800, (sample_rate - 1 - i) / 800)
            sample = int(
                8000 * envelope * math.sin(2 * math.pi * 440 * i / sample_rate)
            )
            samples.extend(struct.pack("<h", sample))

        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as audio:
            audio.setnchannels(1)
            audio.setsampwidth(2)
            audio.setframerate(sample_rate)
            audio.writeframes(samples)
        return buffer
