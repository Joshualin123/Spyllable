import json

from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt

from . import game_logic


# Legacy endpoints kept so older clients keep working. New clients use the
# session endpoints in session_views.py.
@csrf_exempt
def get_word(request):
    word, syllables = game_logic.random_word()
    return JsonResponse({"word": word, "syllables": syllables})


@csrf_exempt
def check_word(request):
    try:
        data = json.loads(request.body)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return JsonResponse({"message": "Invalid JSON body"})

    initial = str(data.get("initial_word", "")).strip().lower()
    u_input = str(data.get("input_word", "")).strip().lower()

    from .database import get_check_syllables
    syllables = get_check_syllables(initial)

    if syllables is None:
        return JsonResponse({"message": "Invalid previous word"})

    message, points = game_logic.score_answer(syllables, u_input)
    if message == "Valid":
        return JsonResponse({"message": message, "points": points})
    return JsonResponse({"message": message})
