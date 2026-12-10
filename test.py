import requests
from bs4 import BeautifulSoup


def print_secret_message(url: str) -> None:
    """Fetch a published Google Doc and print the character grid it describes."""
    response = requests.get(url, timeout=30)
    response.raise_for_status()
    response.encoding = "utf-8"

    table = BeautifulSoup(response.text, "html.parser").find("table")
    if table is None:
        raise ValueError("No table found in the document.")

    # Map each (x, y) position to its character, skipping the header row.
    grid = {}
    for row in table.find_all("tr")[1:]:
        x, char, y = (cell.get_text(strip=True) for cell in row.find_all("td"))
        grid[(int(x), int(y))] = char

    if not grid:
        return

    max_x = max(x for x, _ in grid)
    max_y = max(y for _, y in grid)

    # y = 0 is the bottom row, so print from the highest y down to 0.
    for y in range(max_y, -1, -1):
        print("".join(grid.get((x, y), " ") for x in range(max_x + 1)))