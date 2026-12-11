import pytest
from app import app


@pytest.fixture
def client():
    app.config["TESTING"] = True
    with app.test_client() as client:
        yield client


def test_index_status(client):
    response = client.get("/")
    assert response.status_code == 200


def test_index_json(client):
    response = client.get("/")
    data = response.get_json()
    assert data == {"message": "hello"}


def test_index_content_type(client):
    response = client.get("/")
    assert response.content_type == "application/json"
